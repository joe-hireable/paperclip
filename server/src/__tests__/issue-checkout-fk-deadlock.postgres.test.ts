import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("checkout ownership foreign-key lock order", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("issue-checkout-fk-deadlock-");
    db = createDb(temporary.connectionString);
  }, 90_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  const lockWaiters = async () => (await db.execute<{ count: number }>(sql`select count(*)::int as count
    from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0]?.count ?? 0;

  it("ownership checks do not deadlock with a write that references the run and then the task", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `K${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Assignee", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "manual", startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Foreign-key race", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, checkoutRunId: runId, executionRunId: runId, executionLockedAt: new Date(),
    });

    let referencedRun!: () => void;
    let continueWrite!: () => void;
    const runReferenced = new Promise<void>((resolve) => { referencedRun = resolve; });
    const writeMayContinue = new Promise<void>((resolve) => { continueWrite = resolve; });
    const write = db.transaction(async (tx) => {
      await tx.insert(activityLog).values({
        companyId, actorType: "agent", actorId: agentId, agentId, runId,
        action: "issue.comment_added", entityType: "issue", entityId: issueId,
      });
      referencedRun();
      await writeMayContinue;
      await tx.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId, createdByRunId: runId, body: "progress" });
    });
    void write.catch(() => undefined);
    await Promise.race([runReferenced, write]);

    const ownership = issueService(db).assertCheckoutOwner(issueId, agentId, runId);
    void ownership.catch(() => undefined);
    let ownershipSettled = false;
    void ownership.finally(() => { ownershipSettled = true; }).catch(() => undefined);
    await vi.waitFor(async () => {
      if (!ownershipSettled) expect(await lockWaiters()).toBeGreaterThan(0);
    }, { timeout: 10_000, interval: 25 });
    continueWrite();

    const [owned, written] = await Promise.allSettled([ownership, write]);
    expect(written).toMatchObject({ status: "fulfilled" });
    expect(owned).toMatchObject({ status: "fulfilled", value: { checkoutRunId: runId, executionRunId: runId } });
    const [row] = await db.select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues).where(eq(issues.id, issueId));
    expect(row).toEqual({ checkoutRunId: runId, executionRunId: runId });
  }, 30_000);
});
