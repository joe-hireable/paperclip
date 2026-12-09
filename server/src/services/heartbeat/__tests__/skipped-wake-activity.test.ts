import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, companies, issues, applyPendingMigrations, closeRegisteredClients, createDb, type Db } from "@paperclipai/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { logSkippedWakeActivity, resetSkippedWakeDedup } from "../skipped-wake-activity.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_SKIPPED_WAKE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("skipped wake activity", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId: string;

  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external, { maxConnections: 4 }); }
    else { database = await startEmbeddedPostgresTestDatabase("skipped-wake-"); db = createDb(database!.connectionString); }
  }, 90_000);

  afterAll(async () => {
    if (external) await closeRegisteredClients(external);
    else await database?.cleanup();
  });

  beforeEach(async () => {
    companyId = randomUUID();
    resetSkippedWakeDedup();
    await db.insert(companies).values({ id: companyId, name: "Wake test", issuePrefix: `WK${companyId.slice(0, 6)}` });
  });

  async function createIssue() {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title: "Test issue", status: "in_progress" });
    return id;
  }

  async function createAgent() {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name: "Test agent", adapterType: "claude_local",
      status: "idle", heartbeatEnabled: true, lifecycleState: "ready", lifecycleVersion: 1,
    });
    return id;
  }

  async function countActivities(issueId: string, action = "issue.wake_skipped") {
    const rows = await db.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, action),
    ));
    return rows.length;
  }

  it("creates exactly one activity entry for a skipped wake", async () => {
    const agentId = await createAgent();
    const issueId = await createIssue();

    const written = await logSkippedWakeActivity(
      db, companyId, agentId, issueId, "heartbeat.wakeOnDemand.disabled", "on_demand",
    );

    expect(written).toBe(true);
    expect(await countActivities(issueId)).toBe(1);
  });

  it("de-duplicates repeated skips for the same issue+reason within the same hour", async () => {
    const agentId = await createAgent();
    const issueId = await createIssue();

    const first = await logSkippedWakeActivity(
      db, companyId, agentId, issueId, "heartbeat.wakeOnDemand.disabled", "on_demand",
    );
    const second = await logSkippedWakeActivity(
      db, companyId, agentId, issueId, "heartbeat.wakeOnDemand.disabled", "on_demand",
    );

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(await countActivities(issueId)).toBe(1);
  });

  it("allows separate entries for different reasons on the same issue", async () => {
    const agentId = await createAgent();
    const issueId = await createIssue();

    await logSkippedWakeActivity(db, companyId, agentId, issueId, "heartbeat.disabled", "timer");
    await logSkippedWakeActivity(db, companyId, agentId, issueId, "heartbeat.wakeOnDemand.disabled", "on_demand");

    expect(await countActivities(issueId)).toBe(2);
  });

  it("allows separate entries for different issues with the same reason", async () => {
    const agentId = await createAgent();
    const issue1 = await createIssue();
    const issue2 = await createIssue();

    await logSkippedWakeActivity(db, companyId, agentId, issue1, "heartbeat.disabled", "timer");
    await logSkippedWakeActivity(db, companyId, agentId, issue2, "heartbeat.disabled", "timer");

    expect(await countActivities(issue1)).toBe(1);
    expect(await countActivities(issue2)).toBe(1);
  });

  it("suppresses via in-memory dedup even after the DB entry is gone", async () => {
    const agentId = await createAgent();
    const issueId = await createIssue();

    await logSkippedWakeActivity(db, companyId, agentId, issueId, "heartbeat.disabled", "timer");
    await db.delete(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.wake_skipped"),
    ));
    expect(await countActivities(issueId)).toBe(0);

    const suppressed = await logSkippedWakeActivity(
      db, companyId, agentId, issueId, "heartbeat.disabled", "timer",
    );
    expect(suppressed).toBe(false);
    expect(await countActivities(issueId)).toBe(0);
  });
}, 90_000);
