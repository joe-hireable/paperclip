import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { agents, companies, environmentLeases, heartbeatRuns, applyPendingMigrations, closeRegisteredClients, createDb, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { agentExecutionsHaveStopped, agentExecutionStopBlocker } from "../agent-execution-stop.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_SSH_LEASE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("SSH lease cleanup", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId: string;

  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external, { maxConnections: 4 }); }
    else { database = await startEmbeddedPostgresTestDatabase("ssh-lease-"); db = createDb(database!.connectionString); }
  }, 90_000);

  afterAll(async () => {
    if (external) await closeRegisteredClients(external);
    else await database?.cleanup();
  });

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "SSH test", issuePrefix: `SS${companyId.slice(0, 6)}` });
  });

  async function createAgent() {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name: "Test agent", adapterType: "claude_local",
      status: "idle", heartbeatEnabled: true, lifecycleState: "pausing",
      lifecycleVersion: 1, lifecycleHolds: ["manual"],
    });
    return id;
  }

  describe("pending_cleanup SSH lease blocks pause", () => {
    it("blocks agentExecutionsHaveStopped when an SSH lease is pending_cleanup", async () => {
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

      const stopped = await agentExecutionsHaveStopped(db, [agentId]);
      expect(stopped).toBe(false);

      const blocker = await agentExecutionStopBlocker(db, [agentId]);
      expect(blocker).toBe("environment_lease_unreleased");
    });
  });

  describe("abandoned SSH lease allows pause to complete", () => {
    it("treats an abandoned SSH lease as resolved", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "succeeded",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", invocationSource: "on_demand",
      });
      await db.insert(environmentLeases).values({
        id: randomUUID(), companyId, heartbeatRunId: runId,
        status: "retained", cleanupStatus: "abandoned",
        provider: "ssh", releasedAt: new Date(),
        failureReason: "ssh_lease_cleanup_abandoned",
        metadata: { abandonedAt: new Date().toISOString(), abandonReason: "ssh_cleanup_exhausted", abandonedAfterAttempts: 10 },
      });

      const stopped = await agentExecutionsHaveStopped(db, [agentId]);
      expect(stopped).toBe(true);
    });

    it("does not treat cleanupStatus=failed as resolved", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", invocationSource: "on_demand",
      });
      await db.insert(environmentLeases).values({
        id: randomUUID(), companyId, heartbeatRunId: runId,
        status: "retained", cleanupStatus: "failed",
        provider: "ssh", releasedAt: new Date(),
      });

      const stopped = await agentExecutionsHaveStopped(db, [agentId]);
      expect(stopped).toBe(false);
    });

    it("treats cleanupStatus=success as resolved (baseline behavior preserved)", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "succeeded",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", invocationSource: "on_demand",
      });
      await db.insert(environmentLeases).values({
        id: randomUUID(), companyId, heartbeatRunId: runId,
        status: "retained", cleanupStatus: "success",
        provider: "ssh", releasedAt: new Date(),
      });

      const stopped = await agentExecutionsHaveStopped(db, [agentId]);
      expect(stopped).toBe(true);
    });
  });
}, 90_000);
