import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentRuntimeState, agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { PROVIDER_RATE_LIMITS_SCHEMA } from "@paperclipai/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { loadUsageGateSnapshots, resolveUsageGateAccount, USAGE_GATE_READ_TIMEOUT_MS } from "../services/heartbeat/usage-gate.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

vi.mock("../services/heartbeat/usage-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/usage-gate.js")>();
  return { ...actual, loadUsageGateSnapshots: vi.fn(actual.loadUsageGateSnapshots) };
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping usage gate tests: ${recoveryPostgresSupport.reason}`);

/**
 * The opt-in usage gate holds new work while the account's reported usage is
 * at or above the operator's threshold, and never blocks on missing or stale
 * evidence.
 */
describePostgres("heartbeat pre-dispatch usage gate", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched = new Set<string>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-usage-gate-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-usage-gate-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.add(input.runId);
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  const snapshot = (usedPercent: number, opts: { observedMinutesAgo?: number; resetsInMinutes?: number } = {}) => ({
    schema: PROVIDER_RATE_LIMITS_SCHEMA,
    provider: "openai",
    windows: [{
      id: "primary", label: "5-hour window", shortLabel: "5h", windowMinutes: 300, usedPercent,
      resetsAt: new Date(Date.now() + (opts.resetsInMinutes ?? 120) * 60_000).toISOString(), status: null,
    }],
    credits: null,
    limitReached: null,
    observedAt: new Date(Date.now() - (opts.observedMinutesAgo ?? 5) * 60_000).toISOString(),
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const userId = `gate-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Gate user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Usage gate fixture", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    return { companyId, userId, nextIssue: 1 };
  }

  async function seedAgent(company: Awaited<ReturnType<typeof seedCompany>>, rateLimits: unknown, runtimeConfig: Record<string, unknown> = {}) {
    const agentId = randomUUID(), issueId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: company.companyId, name: "Gated agent", adapterType, status: "idle", adapterConfig: {}, runtimeConfig });
    await db.insert(issues).values({ id: issueId, companyId: company.companyId, title: "Process the next package", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: company.userId, issueNumber: company.nextIssue++ });
    if (rateLimits) {
      await db.insert(agentRuntimeState).values({ agentId, companyId: company.companyId, adapterType, stateJson: { providerRateLimits: rateLimits } });
    }
    return { companyId: company.companyId, agentId, issueId };
  }

  async function wake(f: { agentId: string; issueId: string }, manual = false) {
    const run = await heartbeat.wakeup(f.agentId, manual
      ? { source: "on_demand", triggerDetail: "manual", reason: "manual", payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } }
      : { source: "automation", triggerDetail: "system", reason: "issue_assigned", payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return finished;
  }

  it("holds work at the threshold and schedules a re-check at the window reset", async () => {
    vi.stubEnv("PAPERCLIP_USAGE_GATE_HOLD_PERCENT", "90");
    const f = await seedAgent(await seedCompany(), snapshot(95));
    const finished = await wake(f);

    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({
      status: "cancelled",
      errorCode: "provider_limit_wait",
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: {
          category: "usage_gate", resetReported: true,
          usageGate: { scope: "agent", window: "primary", usedPercent: 95, threshold: 90, sourceAgentId: f.agentId },
        },
      },
    });
    const resetsAt = Date.parse(String((snapshot(95).windows[0]).resetsAt));
    const retry = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
      .find(run => run.status === "scheduled_retry");
    expect(retry).toMatchObject({ scheduledRetryReason: "ai_connection_pool_wait" });
    expect(Math.abs(retry!.scheduledRetryAt!.getTime() - resetsAt)).toBeLessThan(60_000);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    expect(events).toContainEqual(expect.objectContaining({
      level: "warn",
      payload: expect.objectContaining({ decision: "hold", usedPercent: 95, threshold: 90, window: "primary", retryScheduled: true }),
    }));
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue.status).not.toBe("blocked");
  }, 60_000);

  it("dispatches when disabled, below the threshold, stale, rolled over, missing, or manual", async () => {
    const company = await seedCompany();
    expect(dispatched.has((await wake(await seedAgent(company, snapshot(99)))).id)).toBe(true);

    vi.stubEnv("PAPERCLIP_USAGE_GATE_HOLD_PERCENT", "90");
    expect(dispatched.has((await wake(await seedAgent(company, snapshot(60)))).id)).toBe(true);
    expect(dispatched.has((await wake(await seedAgent(company, snapshot(99, { observedMinutesAgo: 240 })))).id)).toBe(true);
    expect(dispatched.has((await wake(await seedAgent(company, snapshot(99, { resetsInMinutes: -1 })))).id)).toBe(true);
    expect(dispatched.has((await wake(await seedAgent(company, null))).id)).toBe(true);
    expect(dispatched.has((await wake(await seedAgent(company, { schema: "unknown" }))).id)).toBe(true);
    expect(dispatched.has((await wake(await seedAgent(company, snapshot(99)), true)).id)).toBe(true);
  }, 120_000);

  it("records a warning between the thresholds and still starts the work", async () => {
    vi.stubEnv("PAPERCLIP_USAGE_GATE_HOLD_PERCENT", "95");
    vi.stubEnv("PAPERCLIP_USAGE_GATE_WARN_PERCENT", "80");
    const finished = await wake(await seedAgent(await seedCompany(), snapshot(85)));
    expect(dispatched.has(finished.id)).toBe(true);
    expect(finished.status).toBe("succeeded");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "usage_gate", level: "warn",
      payload: expect.objectContaining({ decision: "warn", usedPercent: 85, threshold: 80 }),
    }));
  }, 60_000);

  it("shares one host login's usage across unbound agents only when configured", async () => {
    vi.stubEnv("PAPERCLIP_USAGE_GATE_HOLD_PERCENT", "90");
    const company = await seedCompany();
    const busy = await seedAgent(company, snapshot(97));
    const idle = await seedAgent(company, null);
    expect(dispatched.has((await wake(idle)).id)).toBe(true);

    vi.stubEnv("PAPERCLIP_USAGE_GATE_SHARE_UNBOUND_LOGINS", "true");
    const sibling = await seedAgent(company, null);
    const held = await wake(sibling);
    expect(dispatched.has(held.id)).toBe(false);
    expect(held.resultJson).toMatchObject({ providerLimitWait: { usageGate: { scope: "unbound_login", sourceAgentId: busy.agentId } } });

    // Another company's identical login never holds this one.
    const otherCompanyAgent = await seedAgent(await seedCompany(), null);
    expect(dispatched.has((await wake(otherCompanyAgent)).id)).toBe(true);
  }, 120_000);

  it("groups agents by AI connection within one company", async () => {
    const company = await seedCompany();
    const other = await seedCompany();
    const connectionId = randomUUID();
    const binding = { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId, grantId: randomUUID() } };
    const first = await seedAgent(company, snapshot(70), binding);
    const second = await seedAgent(company, snapshot(92), binding);
    await seedAgent(company, snapshot(99));
    await seedAgent(other, snapshot(100), binding);
    const [agent] = await db.select().from(agents).where(eq(agents.id, first.agentId));
    const account = resolveUsageGateAccount(agent, { shareUnboundLogins: false });
    const sources = await loadUsageGateSnapshots(db, agent, account);
    expect(account.scope).toBe("ai_connection");
    expect(sources.map(source => source.agentId).sort()).toEqual([first.agentId, second.agentId].sort());
  }, 60_000);

  it("reads every agent on an account with more agents than one page", async () => {
    vi.stubEnv("PAPERCLIP_USAGE_GATE_HOLD_PERCENT", "90");
    const company = await seedCompany();
    const connectionId = randomUUID();
    const binding = { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId, grantId: randomUUID() } };
    const ids = Array.from({ length: 205 }, () => randomUUID()).sort();
    await db.insert(agents).values(ids.map(id => ({ id, companyId: company.companyId, name: "Pool agent", adapterType, status: "idle",
      adapterConfig: {}, runtimeConfig: binding })));
    await db.insert(agentRuntimeState).values(ids.map((agentId, index) => ({ agentId, companyId: company.companyId, adapterType,
      stateJson: { providerRateLimits: snapshot(index === ids.length - 1 ? 96 : 40) } })));
    const [agent] = await db.select().from(agents).where(eq(agents.id, ids[0]!));
    const account = resolveUsageGateAccount(agent, { shareUnboundLogins: false });
    const sources = await loadUsageGateSnapshots(db, agent, account);
    expect(new Set(sources.map(source => source.agentId))).toEqual(new Set(ids));

    // Once the caller gives up, no further page is read.
    const controller = new AbortController();
    const abandoned = loadUsageGateSnapshots(db, agent, account, { signal: controller.signal });
    controller.abort(new Error("gave up"));
    await expect(abandoned).rejects.toThrow("gave up");

    const f = await seedAgent(company, null, binding);
    const held = await wake(f);
    expect(dispatched.has(held.id)).toBe(false);
    expect(held.resultJson).toMatchObject({ providerLimitWait: { usageGate: { scope: "ai_connection", sourceAgentId: ids[ids.length - 1] } } });
  }, 60_000);

  it("starts the work when reading usage snapshots does not finish in time", async () => {
    vi.stubEnv("PAPERCLIP_USAGE_GATE_HOLD_PERCENT", "90");
    const f = await seedAgent(await seedCompany(), snapshot(99));
    vi.mocked(loadUsageGateSnapshots).mockImplementationOnce(() => new Promise(() => {}));
    const startedAt = Date.now();
    const finished = await wake(f);
    expect(dispatched.has(finished.id)).toBe(true);
    expect(finished.status).toBe("succeeded");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(USAGE_GATE_READ_TIMEOUT_MS - 100);
  }, 60_000);
});
