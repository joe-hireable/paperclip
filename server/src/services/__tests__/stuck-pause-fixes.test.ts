import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { agents, companies, environmentLeases, heartbeatRuns, heartbeatRunEvents, nativeRunFinalizations, applyPendingMigrations, closeRegisteredClients, createDb, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { agentExecutionsHaveStopped, agentExecutionStopBlocker } from "../agent-execution-stop.js";
import { lifecyclePendingRetryDelayMs } from "../../modules/agent-lifecycle/adapters/postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_STUCK_PAUSE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("stuck-pause fixes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId: string;
  const adapterType = "claude_local";

  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external, { maxConnections: 4 }); }
    else { database = await startEmbeddedPostgresTestDatabase("stuck-pause-"); db = createDb(database!.connectionString); }
  }, 90_000);

  afterAll(async () => {
    if (external) await closeRegisteredClients(external);
    else await database?.cleanup();
  });

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stuck pause test", issuePrefix: `SP${companyId.slice(0, 6)}` });
  });

  async function createAgent(opts: { adapterType?: string } = {}) {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name: "Test agent", adapterType: opts.adapterType ?? adapterType,
      status: "idle", heartbeatEnabled: true, lifecycleState: "pausing",
      lifecycleVersion: 1, lifecycleHolds: ["manual"],
    });
    return id;
  }

  describe("legacyBeforeDispatch proof (upstream #15383)", () => {
    it("acknowledges a cancelled conversation-adapter run preparing with no process identity", async () => {
      const agentId = await createAgent({ adapterType: "codex_local" });
      const runId = randomUUID();
      const expiredBootId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", executionStage: "preparing",
        invocationSource: "on_demand",
        controllerBootId: expiredBootId,
        controllerLeaseExpiresAt: new Date(Date.now() - 60_000),
        runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
      });

      const stopped = await agentExecutionsHaveStopped(db, [agentId]);
      expect(stopped).toBe(true);
    });

    it("blocks when the conversation-adapter run has an active controller lease", async () => {
      const agentId = await createAgent({ adapterType: "claude_local" });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", executionStage: "preparing",
        invocationSource: "on_demand",
        controllerBootId: randomUUID(),
        controllerLeaseExpiresAt: new Date(Date.now() + 60_000),
        runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      });

      const stopped = await agentExecutionsHaveStopped(db, [agentId]);
      expect(stopped).toBe(false);
    });

    it("blocks when the run has a live process identity (not a pre-dispatch case)", async () => {
      const agentId = await createAgent({ adapterType: "grok_local" });
      const runId = randomUUID();
      // Use the current process PID without a processStartedAt so the
      // start-time comparison is skipped and the PID liveness probe returns true.
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", executionStage: "preparing",
        invocationSource: "on_demand",
        processPid: process.pid,
        controllerBootId: randomUUID(),
        controllerLeaseExpiresAt: new Date(Date.now() - 60_000),
        runnerProfileJson: { adapterDispatch: { adapterType: "grok_local" } },
      });

      const blocker = await agentExecutionStopBlocker(db, [agentId]);
      expect(blocker).toBe("run_process_alive");
    });
  });

  describe("agentExecutionStopBlocker returns a reason string", () => {
    it("returns null when all executions are stopped", async () => {
      const agentId = await createAgent();
      const blocker = await agentExecutionStopBlocker(db, [agentId]);
      expect(blocker).toBeNull();
    });

    it("returns environment_lease_unreleased for a pending_cleanup lease", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", invocationSource: "on_demand",
      });
      await db.insert(environmentLeases).values({
        id: randomUUID(), companyId, heartbeatRunId: runId,
        status: "pending_cleanup", provider: "ssh",
      });

      const blocker = await agentExecutionStopBlocker(db, [agentId]);
      expect(blocker).toBe("environment_lease_unreleased");
    });

    it("returns legacy_stop_unproven for an unacknowledged legacy cancellation", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy",
        invocationSource: "on_demand",
      });

      const blocker = await agentExecutionStopBlocker(db, [agentId]);
      expect(blocker).toBe("legacy_stop_unproven");
    });
  });

  describe("lifecycle pending retry backoff", () => {
    it("starts at 2s and increases toward 60s", () => {
      expect(lifecyclePendingRetryDelayMs(0)).toBe(2_000);
      expect(lifecyclePendingRetryDelayMs(1)).toBe(3_000);
      expect(lifecyclePendingRetryDelayMs(5)).toBeGreaterThan(10_000);
      expect(lifecyclePendingRetryDelayMs(20)).toBe(60_000);
      expect(lifecyclePendingRetryDelayMs(100)).toBe(60_000);
    });

    it("never exceeds 60s", () => {
      for (let i = 0; i <= 100; i++) {
        expect(lifecyclePendingRetryDelayMs(i)).toBeLessThanOrEqual(60_000);
      }
    });
  });
}, 90_000);
