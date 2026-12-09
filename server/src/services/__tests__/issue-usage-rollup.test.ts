import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { agents, companies, heartbeatRunEvents, heartbeatRuns, issues, applyPendingMigrations, closeRegisteredClients, createDb, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { issueUsageRollup } from "../issue-usage-rollup.js";
import { issueContextUsage } from "../issue-context-usage.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_USAGE_ROLLUP_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("issue usage rollup", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId: string;

  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external, { maxConnections: 4 }); }
    else { database = await startEmbeddedPostgresTestDatabase("usage-rollup-"); db = createDb(database!.connectionString); }
  }, 90_000);

  afterAll(async () => {
    if (external) await closeRegisteredClients(external);
    else await database?.cleanup();
  });

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Usage test", issuePrefix: `UR${companyId.slice(0, 6)}` });
  });

  async function createIssue(opts: { parentId?: string; executionState?: Record<string, unknown> } = {}) {
    const id = randomUUID();
    await db.insert(issues).values({
      id, companyId, title: "Test issue", status: "in_progress",
      parentId: opts.parentId ?? null,
      executionState: opts.executionState ?? null,
    });
    return id;
  }

  async function createAgent() {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name: "Test agent", adapterType: "claude_local",
      status: "idle", lifecycleState: "ready", lifecycleVersion: 1,
    });
    return id;
  }

  async function createRun(agentId: string, issueId: string, usage?: Record<string, unknown>) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id, companyId, agentId, issueId,
      status: "succeeded", invocationSource: "on_demand",
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
      usageJson: usage ?? { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 500, costUsdExact: "0.05" },
    });
    return id;
  }

  let eventSeq = 1;
  async function addUsageEvent(runId: string, agentId: string) {
    await db.insert(heartbeatRunEvents).values({
      companyId, runId, agentId, seq: eventSeq++,
      eventType: "item.completed",
      payload: { prpEvent: { payload: { kind: "usage" } } },
    });
  }

  async function addCompactionEvent(runId: string, agentId: string, compactionId?: string) {
    await db.insert(heartbeatRunEvents).values({
      companyId, runId, agentId, seq: eventSeq++,
      eventType: "context.compacted",
      payload: { prpEvent: { payload: { compactionId: compactionId ?? randomUUID() } } },
    });
  }

  it("returns correct totals for a single-issue tree", async () => {
    const agentId = await createAgent();
    const rootId = await createIssue();
    const runId = await createRun(agentId, rootId);
    await addUsageEvent(runId, agentId);
    await addUsageEvent(runId, agentId);

    const rollup = await issueUsageRollup(db, companyId, rootId);

    expect(rollup.issueId).toBe(rootId);
    expect(rollup.issueCount).toBe(1);
    expect(rollup.runCount).toBe(1);
    expect(rollup.inputTokens).toBe(1000);
    expect(rollup.cachedInputTokens).toBe(200);
    expect(rollup.outputTokens).toBe(500);
    expect(rollup.modelCalls).toBe(2);
    expect(rollup.cacheHitPercent).toBeCloseTo(16.7, 0);
  });

  it("aggregates across the full issue tree", async () => {
    const agentId = await createAgent();
    const rootId = await createIssue();
    const childId = await createIssue({ parentId: rootId });
    const grandchildId = await createIssue({ parentId: childId });

    await createRun(agentId, rootId, { inputTokens: 100, cachedInputTokens: 50, outputTokens: 25 });
    await createRun(agentId, childId, { inputTokens: 200, cachedInputTokens: 100, outputTokens: 50 });
    await createRun(agentId, grandchildId, { inputTokens: 300, cachedInputTokens: 150, outputTokens: 75 });

    const rollup = await issueUsageRollup(db, companyId, rootId);

    expect(rollup.issueCount).toBe(3);
    expect(rollup.runCount).toBe(3);
    expect(rollup.inputTokens).toBe(600);
    expect(rollup.cachedInputTokens).toBe(300);
    expect(rollup.outputTokens).toBe(150);
    expect(rollup.cacheHitPercent).toBeCloseTo(33.3, 0);
  });

  it("counts compactions from run events", async () => {
    const agentId = await createAgent();
    const rootId = await createIssue();
    const runId = await createRun(agentId, rootId);
    const compId = randomUUID();
    await addCompactionEvent(runId, agentId, compId);
    await addCompactionEvent(runId, agentId, compId);
    await addCompactionEvent(runId, agentId, randomUUID());

    const rollup = await issueUsageRollup(db, companyId, rootId);
    expect(rollup.compactions).toBe(2);
  });

  it("includes review rounds from execution state", async () => {
    const agentId = await createAgent();
    const rootId = await createIssue({
      executionState: { changesRequestedCount: 2, lastDecisionOutcome: "changes_requested" },
    });
    await createRun(agentId, rootId);

    const rollup = await issueUsageRollup(db, companyId, rootId);

    expect(rollup.reviewRounds).toHaveLength(1);
    expect(rollup.reviewRounds[0]).toEqual({
      issueId: rootId,
      changesRequestedCount: 2,
      lastDecisionOutcome: "changes_requested",
    });
  });

  it("returns zeroes for an issue tree with no runs", async () => {
    const rootId = await createIssue();

    const rollup = await issueUsageRollup(db, companyId, rootId);

    expect(rollup.runCount).toBe(0);
    expect(rollup.inputTokens).toBe(0);
    expect(rollup.modelCalls).toBe(0);
    expect(rollup.cacheHitPercent).toBeNull();
    expect(rollup.reviewRounds).toHaveLength(0);
  });

  it("context-usage returns null when runs have tokens but no context-window report, while usage-rollup returns totals", async () => {
    const agentId = await createAgent();
    const rootId = await createIssue();
    await createRun(agentId, rootId, { inputTokens: 50000, cachedInputTokens: 20000, outputTokens: 10000 });
    await createRun(agentId, rootId, { inputTokens: 87000, cachedInputTokens: 30000, outputTokens: 15000 });

    await db.update(issues).set({ assigneeAgentId: agentId }).where(eq(issues.id, rootId));
    const issue = await db.select().from(issues).where(eq(issues.id, rootId)).then(r => r[0]!);

    const contextUsage = await issueContextUsage(db, companyId, issue);
    expect(contextUsage).toBeNull();

    const rollup = await issueUsageRollup(db, companyId, rootId);
    expect(rollup.runCount).toBe(2);
    expect(rollup.inputTokens).toBe(137000);
  });
}, 90_000);
