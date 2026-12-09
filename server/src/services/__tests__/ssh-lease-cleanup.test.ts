import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { agents, companies, environmentLeases, heartbeatRuns, applyPendingMigrations, closeRegisteredClients, createDb, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { agentExecutionsHaveStopped } from "../agent-execution-stop.js";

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
      status: "idle", lifecycleState: "pausing",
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

      expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);
    });
  });

  describe("abandoned SSH lease allows pause to complete", () => {
    it("treats an abandoned SSH lease as resolved (retained/abandoned with releasedAt)", async () => {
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
        metadata: { sshAbandonAttempts: 3, abandonedAt: new Date().toISOString() },
      });

      expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
    });

    it("treats an abandoned SSH lease as resolved even on a cancelled run with no termination receipt", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "cancelled",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", invocationSource: "on_demand",
        resultJson: { executionCancellation: { state: "acknowledged" } },
      });
      await db.insert(environmentLeases).values({
        id: randomUUID(), companyId, heartbeatRunId: runId,
        status: "retained", cleanupStatus: "abandoned",
        provider: "ssh", releasedAt: new Date(),
        failureReason: "ssh_lease_cleanup_abandoned",
      });

      expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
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

      expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);
    });

    it("the abandon counter is independent of the capped attempt count", async () => {
      const agentId = await createAgent();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, status: "succeeded",
        startedAt: new Date(), finishedAt: new Date(),
        runtimeMode: "legacy", invocationSource: "on_demand",
      });
      const leaseId = randomUUID();
      await db.insert(environmentLeases).values({
        id: leaseId, companyId, heartbeatRunId: runId,
        status: "pending_cleanup", provider: "ssh",
        metadata: {
          pendingCleanupRetryAttempts: 6,
          sshAbandonAttempts: 2,
        },
      });

      expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);

      await db.update(environmentLeases).set({
        status: "retained", cleanupStatus: "abandoned",
        releasedAt: new Date(),
        failureReason: "ssh_lease_cleanup_abandoned",
        metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({ sshAbandonAttempts: 3 })}::jsonb`,
      }).where(eq(environmentLeases.id, leaseId));

      expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
    });
  });
}, 90_000);
