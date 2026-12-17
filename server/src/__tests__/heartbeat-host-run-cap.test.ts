import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { hostRunCapBlockedAgentIds, requestHostRunCapDrain, resetHostRunCapState } from "../services/heartbeat/host-run-cap.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping host run cap tests: ${recoveryPostgresSupport.reason}`);

type Outcome = AdapterExecutionResult | Error;
const SUCCESS: AdapterExecutionResult = { exitCode: 0, signal: null, timedOut: false, resultJson: {} };

/**
 * The opt-in host-wide cap keeps runs beyond the limit queued and starts them
 * as soon as any run on the instance leaves `running`, whatever the reason.
 */
describePostgres("heartbeat host-wide concurrent run cap", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterTypes = ["codex_local", "claude_local"] as const;
  const started = new Set<string>();
  const outcomes = new Map<string, Outcome>();
  let autoFinish = false;
  const finishers = new Map<string, (outcome: Outcome) => void>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-host-run-cap-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-host-run-cap-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    for (const type of adapterTypes) {
      registerServerAdapter({
        type, supportsLocalAgentJwt: false,
        execute: async input => {
          started.add(input.runId);
          const outcome = outcomes.get(input.runId)
            ?? (autoFinish ? SUCCESS : await new Promise<Outcome>(resolve => finishers.set(input.runId, resolve)));
          outcomes.set(input.runId, outcome);
          if (outcome instanceof Error) throw outcome;
          if (outcome.exitCode === 0) {
            const issueId = String(input.context.issueId);
            await db.insert(issueComments).values({ companyId: input.agent.companyId, issueId, authorAgentId: input.agent.id,
              createdByRunId: input.runId, body: "Package processed." });
            await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
          }
          return outcome;
        },
        testEnvironment: async () => ({ adapterType: type, status: "pass", checks: [], testedAt: new Date().toISOString() }),
      });
    }
  }, 60_000);

  afterEach(async () => {
    autoFinish = true;
    vi.unstubAllEnvs();
    for (const finish of finishers.values()) finish(SUCCESS);
    finishers.clear();
    await heartbeat.drainActiveRunExecutions();
    resetHostRunCapState();
    autoFinish = false;
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    for (const type of adapterTypes) unregisterServerAdapter(type);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
    const deadline = Date.now() + 20_000;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  async function seedCompany() {
    const companyId = randomUUID();
    const userId = `cap-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Cap user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Run cap fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    return { companyId, userId, nextIssue: 1 };
  }

  async function seedAgent(company: Awaited<ReturnType<typeof seedCompany>>, adapterType: (typeof adapterTypes)[number] = "codex_local") {
    const agentId = randomUUID(), issueId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: company.companyId, name: `Worker ${company.nextIssue}`, adapterType, status: "idle", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId: company.companyId, title: `Package ${company.nextIssue}`, status: "todo",
      assigneeAgentId: agentId, responsibleUserId: company.userId, issueNumber: company.nextIssue++ });
    return { agentId, issueId };
  }

  async function seedIssue(company: Awaited<ReturnType<typeof seedCompany>>, agentId: string) {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: company.companyId, title: `Package ${company.nextIssue}`, status: "todo",
      assigneeAgentId: agentId, responsibleUserId: company.userId, issueNumber: company.nextIssue++ });
    return { agentId, issueId };
  }

  async function wake(f: { agentId: string; issueId: string }) {
    const run = await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(run).not.toBeNull();
    return run!.id;
  }

  const status = async (runId: string) =>
    (await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]?.status;
  const awaitStarted = (runId: string) => waitFor(() => started.has(runId) && finishers.has(runId), `run ${runId} to start`);
  const awaitStatus = (runId: string, expected: string) => waitFor(async () => (await status(runId)) === expected, `run ${runId} to be ${expected}`);
  async function expectStillQueued(runId: string, agentId: string) {
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await status(runId)).toBe("queued");
    expect(started.has(runId)).toBe(false);
    expect(hostRunCapBlockedAgentIds()).toContain(agentId);
  }
  const finish = (runId: string, outcome: Outcome) => {
    finishers.get(runId)!(outcome);
    finishers.delete(runId);
  };

  it("keeps work over the cap queued and frees the slot on success, failure, timeout, and cancel", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const company = await seedCompany();
    const [a, b, c, d, e] = [await seedAgent(company), await seedAgent(company), await seedAgent(company), await seedAgent(company), await seedAgent(company)];

    const runA = await wake(a);
    await awaitStarted(runA);
    const runB = await wake(b);
    await expectStillQueued(runB, b.agentId);

    finish(runA, SUCCESS);
    await awaitStarted(runB);
    expect(await status(runA)).toBe("succeeded");
    const runC = await wake(c);
    await expectStillQueued(runC, c.agentId);

    finish(runB, { exitCode: 1, signal: null, timedOut: false, errorMessage: "boom", resultJson: {} });
    await awaitStarted(runC);
    expect(await status(runB)).toBe("failed");
    const runD = await wake(d);
    await expectStillQueued(runD, d.agentId);

    finish(runC, { exitCode: null, signal: "SIGTERM", timedOut: true, errorMessage: "timed out", resultJson: {} });
    await awaitStarted(runD);
    expect(["timed_out", "failed"]).toContain(await status(runC));
    const runE = await wake(e);
    await expectStillQueued(runE, e.agentId);

    await heartbeat.cancelRun(runD, "operator stop");
    await awaitStarted(runE);
    expect(await status(runD)).toBe("cancelled");
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
  }, 120_000);

  it("frees the slot when the adapter throws", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const company = await seedCompany();
    const [a, b] = [await seedAgent(company), await seedAgent(company)];
    const runA = await wake(a);
    await awaitStarted(runA);
    const runB = await wake(b);
    await expectStillQueued(runB, b.agentId);
    finish(runA, new Error("adapter crashed"));
    await awaitStarted(runB);
    expect(await status(runA)).toBe("failed");
  }, 60_000);

  it("gives a freed slot to agents already waiting before a busy agent's backlog", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const company = await seedCompany();
    const [busy, waiting, late] = [await seedAgent(company), await seedAgent(company), await seedAgent(company)];
    const backlog = [await seedIssue(company, busy.agentId), await seedIssue(company, busy.agentId)];
    const first = await wake(busy);
    await awaitStarted(first);
    const runWaiting = await wake(waiting);
    await expectStillQueued(runWaiting, waiting.agentId);
    const busyQueued: string[] = [];
    for (const f of backlog) busyQueued.push(await wake(f));
    expect(hostRunCapBlockedAgentIds()).toEqual([waiting.agentId, busy.agentId]);

    finish(first, SUCCESS);
    await awaitStarted(runWaiting);
    for (const runId of busyQueued) {
      expect(await status(runId)).toBe("queued");
      expect(started.has(runId)).toBe(false);
    }
    expect(hostRunCapBlockedAgentIds()).toEqual([busy.agentId]);

    // A fresh wake does not jump ahead of the busy agent, which is now waiting.
    const runLate = await wake(late);
    await expectStillQueued(runLate, late.agentId);
    expect(hostRunCapBlockedAgentIds()).toEqual([busy.agentId, late.agentId]);

    finish(runWaiting, SUCCESS);
    await waitFor(() => busyQueued.some(runId => started.has(runId)), "the busy agent's next run to start");
    const second = busyQueued.find(runId => started.has(runId))!;
    await awaitStarted(second);
    expect(started.has(runLate)).toBe(false);

    finish(second, SUCCESS);
    await awaitStarted(runLate);
    const third = busyQueued.find(runId => runId !== second)!;
    expect(await status(third)).toBe("queued");
    expect(hostRunCapBlockedAgentIds()).toEqual([busy.agentId]);
  }, 120_000);

  it("keeps an agent waiting when a freed slot meets another start refusal", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const company = await seedCompany();
    const [a, b] = [await seedAgent(company), await seedAgent(company)];
    const runA = await wake(a);
    await awaitStarted(runA);
    const runB = await wake(b);
    await expectStillQueued(runB, b.agentId);

    vi.stubEnv("PAPERCLIP_MIN_AVAILABLE_MEMORY_MB", String(Number.MAX_SAFE_INTEGER));
    finish(runA, SUCCESS);
    await awaitStatus(runA, "succeeded");
    await heartbeat.drainActiveRunExecutions();
    expect(await status(runB)).toBe("queued");
    expect(started.has(runB)).toBe(false);
    expect(hostRunCapBlockedAgentIds()).toContain(b.agentId);

    vi.stubEnv("PAPERCLIP_MIN_AVAILABLE_MEMORY_MB", "");
    // Stands in for the periodic re-check.
    await requestHostRunCapDrain();
    await awaitStarted(runB);
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
  }, 60_000);

  it("counts a run left running by a previous process until restart recovery settles it", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const company = await seedCompany();
    const [orphanOwner, waiting] = [await seedAgent(company), await seedAgent(company)];
    const startedAt = new Date(Date.now() - 60 * 60_000);
    const [orphan] = await db.insert(heartbeatRuns).values({
      companyId: company.companyId, agentId: orphanOwner.agentId, status: "running", invocationSource: "automation",
      triggerDetail: "system", startedAt, updatedAt: startedAt, contextSnapshot: { issueId: orphanOwner.issueId },
    }).returning();
    const runB = await wake(waiting);
    await expectStillQueued(runB, waiting.agentId);

    await heartbeat.reapOrphanedRuns();
    expect(await status(orphan.id)).not.toBe("running");
    await awaitStarted(runB);
  }, 60_000);

  it("applies a harness sub-cap without limiting other harnesses", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER", "claude_local=1");
    const company = await seedCompany();
    const [claudeA, claudeB, codex] = [await seedAgent(company, "claude_local"), await seedAgent(company, "claude_local"), await seedAgent(company)];
    const runA = await wake(claudeA);
    await awaitStarted(runA);
    const runB = await wake(claudeB);
    const runCodex = await wake(codex);
    await awaitStarted(runCodex);
    await expectStillQueued(runB, claudeB.agentId);
    finish(runA, SUCCESS);
    await awaitStarted(runB);
  }, 60_000);

  it("starts every agent's work concurrently when no cap is configured", async () => {
    const company = await seedCompany();
    const seeded = [await seedAgent(company), await seedAgent(company), await seedAgent(company)];
    const runIds = [];
    for (const f of seeded) runIds.push(await wake(f));
    for (const runId of runIds) await awaitStarted(runId);
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
    for (const runId of runIds) await awaitStatus(runId, "running");
  }, 60_000);
});
