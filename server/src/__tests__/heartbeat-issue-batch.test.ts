import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issueLabels, issues, labels,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { prepareHeartbeatTaskContext } from "../services/heartbeat/task-context.js";
import { issueBatchMarkdown, loadIssueBatch, readIssueBatchConfig, recordIssueBatchOutcome } from "../services/heartbeat/issue-batch.js";
import { logger } from "../middleware/logger.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { buildLowTrustSourceTrust, LOW_TRUST_QUARANTINED_BODY } from "../services/source-trust.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/heartbeat/issue-batch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/issue-batch.js")>();
  return { ...actual, loadIssueBatch: vi.fn(actual.loadIssueBatch) };
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping issue batch tests: ${support.reason}`);

describe("issue batch config and markdown", () => {
  it("is off unless a label is configured and clamps the limits", () => {
    expect(readIssueBatchConfig({})).toBeNull();
    expect(readIssueBatchConfig({ PAPERCLIP_ISSUE_BATCH_LABEL: "  " })).toBeNull();
    expect(readIssueBatchConfig({ PAPERCLIP_ISSUE_BATCH_LABEL: "batch" }))
      .toEqual({ label: "batch", maxChildren: 20, maxDescriptionChars: 4000 });
    expect(readIssueBatchConfig({ PAPERCLIP_ISSUE_BATCH_LABEL: "batch", PAPERCLIP_ISSUE_BATCH_MAX_CHILDREN: "500",
      PAPERCLIP_ISSUE_BATCH_MAX_DESCRIPTION_CHARS: "-1" })).toEqual({ label: "batch", maxChildren: 100, maxDescriptionChars: 4000 });
  });

  it("fences child descriptions so they cannot close the block", () => {
    const markdown = issueBatchMarkdown({
      version: 1, parentIssueId: "p", label: "batch", omittedCount: 0,
      children: [{ id: "c", identifier: null, title: "T", status: "todo", priority: "medium", description: "a ``` b", descriptionTruncated: true }],
    }, { includeDescriptions: true });
    expect(markdown).toContain("````text\na ``` b\n````");
    expect(markdown).toContain("description was truncated");
  });
});

describePostgres("parent-issue batching delivered to an adapter", () => {
  const adapterType = "issue_batch_test";
  const captured = new Map<string, AdapterExecutionContext>();
  const onExecute = new Map<string, (input: AdapterExecutionContext) => Promise<void>>();
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-issue-batch-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "batch-user", name: "Batch user", email: "batch-user@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        captured.set(input.runId, input);
        await onExecute.get(input.agent.id)?.(input);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 30_000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed(options: { label?: string | null } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), parentId = randomUUID();
    let issueNumber = 1;
    await db.insert(companies).values({ id: companyId, name: "Batch fixture", issuePrefix: `B${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "batch-user",
      membershipRole: "member", status: "active" });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Batch worker", adapterType, status: "idle" },
      { id: otherAgentId, companyId, name: "Other worker", adapterType, status: "idle" },
    ]);
    await db.insert(issues).values({ id: parentId, companyId, title: "Batch parent", description: "Parent description canary",
      status: "todo", assigneeAgentId: agentId, responsibleUserId: "batch-user", issueNumber: issueNumber++ });
    if (options.label !== null) {
      const [label] = await db.insert(labels).values({ companyId, name: options.label ?? "Batch", color: "#888888" }).returning();
      await db.insert(issueLabels).values({ companyId, issueId: parentId, labelId: label.id });
    }
    const child = async (values: Partial<typeof issues.$inferInsert> & { title: string }) => {
      const id = randomUUID();
      await db.insert(issues).values({ id, companyId, parentId, status: "todo", responsibleUserId: "batch-user",
        issueNumber: issueNumber++, ...values });
      return id;
    };
    return { companyId, agentId, otherAgentId, parentId, child };
  }

  async function execute(f: { agentId: string; parentId: string }) {
    const run = await heartbeat.wakeup(f.agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_assigned",
      payload: { issueId: f.parentId }, contextSnapshot: { issueId: f.parentId },
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(finished?.status, finished?.error ?? undefined).toBe("succeeded");
    return { finished, context: captured.get(run!.id)!.context };
  }

  it("delivers eligible children with the parent and records per-child outcomes", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_LABEL", "batch");
    const f = await seed();
    const ready = await f.child({ title: "Ready package", description: "Ready description canary" });
    const mine = await f.child({ title: "Claimed package", status: "in_progress", assigneeAgentId: f.agentId, description: "Claimed description canary" });
    const quarantined = await f.child({ title: "Untrusted package", description: "Untrusted body canary",
      sourceTrust: buildLowTrustSourceTrust({ issueId: f.parentId }) });
    const secret = "batch-child-secret-canary";
    const secretChild = await f.child({ title: "Secret package", description: `Uses ${secret}` });
    const priorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: priorRunId, companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "succeeded", contextSnapshot: { issueId: secretChild } });
    await createRunSecretRedactionRegistry(db).register(f.companyId, priorRunId, secret);
    const excluded = await Promise.all([
      f.child({ title: "Done package", status: "done" }),
      f.child({ title: "Cancelled package", status: "cancelled" }),
      f.child({ title: "Backlog package", status: "backlog" }),
      f.child({ title: "Review package", status: "in_review" }),
      f.child({ title: "Other agent package", assigneeAgentId: f.otherAgentId }),
      f.child({ title: "Human package", assigneeUserId: "batch-user" }),
      f.child({ title: "Hidden package", hiddenAt: new Date() }),
    ]);
    const grandchild = randomUUID();
    await db.insert(issues).values({ id: grandchild, companyId: f.companyId, parentId: ready, title: "Grandchild package",
      status: "todo", issueNumber: 99 });

    onExecute.set(f.agentId, async (input) => {
      await db.insert(issueComments).values({ companyId: f.companyId, issueId: ready, authorAgentId: f.agentId,
        createdByRunId: input.runId, body: "Ready package handled." });
      await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, ready));
      await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.parentId, authorAgentId: f.agentId,
        createdByRunId: input.runId, body: "Batch progress." });
    });
    const { finished, context } = await execute(f);

    const included = [ready, mine, quarantined, secretChild];
    expect(context.paperclipIssueBatch).toMatchObject({
      version: 1, parentIssueId: f.parentId, label: "batch", omittedCount: 0,
      children: included.map(id => expect.objectContaining({ id })),
    });
    expect((context.paperclipIssueBatch as { children: unknown[] }).children).toHaveLength(4);
    const full = String(context.paperclipTaskMarkdown);
    const compact = String(context.paperclipTaskMarkdownCompact);
    expect(full).toContain("Parent description canary");
    expect(full).toContain("Batched work packages:");
    for (const id of included) {
      expect(full).toContain(id);
      expect(compact).toContain(id);
    }
    expect(full).toContain("Ready description canary");
    expect(full).toContain("Claimed description canary");
    expect(String(context.paperclipTaskMarkdownAssignment)).toContain("Ready description canary");
    expect(compact).not.toContain("Ready description canary");
    expect(full).not.toContain("Untrusted body canary");
    expect(full).toContain(LOW_TRUST_QUARANTINED_BODY);
    expect(JSON.stringify(context)).not.toContain(secret);
    for (const id of [...excluded, grandchild]) expect(full).not.toContain(id);

    const outcome = (finished.resultJson as { issueBatch?: { children: Array<Record<string, unknown>> } }).issueBatch;
    expect(outcome?.children).toEqual(expect.arrayContaining([
      { id: ready, identifier: null, statusBefore: "todo", statusAfter: "done", commentsByRun: 1 },
      { id: mine, identifier: null, statusBefore: "in_progress", statusAfter: "in_progress", commentsByRun: 0 },
    ]));
    const [stored] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, finished.id));
    expect(stored.contextSnapshot).toMatchObject({ paperclipIssueBatch: { parentIssueId: f.parentId } });
    expect(JSON.stringify((stored.contextSnapshot as Record<string, unknown>).paperclipIssueBatch)).not.toContain("Ready description canary");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    expect(events.filter(event => event.eventType === "issue_batch").map(event => event.message)).toEqual([
      "Batched 4 child issue(s) into this run",
      "Recorded batched child issue outcomes",
    ]);
  }, 60_000);

  it("leaves the single-issue path unchanged when disabled, unlabelled, or without eligible children", async () => {
    const labelled = await seed();
    await labelled.child({ title: "Disabled package" });
    const disabled = await execute(labelled);
    expect(disabled.context.paperclipIssueBatch).toBeUndefined();
    expect(String(disabled.context.paperclipTaskMarkdown)).not.toContain("Batched work packages");
    expect((disabled.finished.resultJson as Record<string, unknown> | null)?.issueBatch).toBeUndefined();

    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_LABEL", "batch");
    const unlabelled = await seed({ label: null });
    await unlabelled.child({ title: "Unlabelled package" });
    expect((await execute(unlabelled)).context.paperclipIssueBatch).toBeUndefined();

    const otherLabel = await seed({ label: "something-else" });
    await otherLabel.child({ title: "Other label package" });
    expect((await execute(otherLabel)).context.paperclipIssueBatch).toBeUndefined();

    const empty = await seed();
    await empty.child({ title: "Finished package", status: "done" });
    const result = await execute(empty);
    expect(result.context.paperclipIssueBatch).toBeUndefined();
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, result.finished.id));
    expect(events.some(event => event.eventType === "issue_batch")).toBe(false);
  }, 60_000);

  it("runs the parent issue on its own when loading the batch fails", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_LABEL", "batch");
    const f = await seed();
    const child = await f.child({ title: "Unreachable package" });
    vi.mocked(loadIssueBatch).mockRejectedValueOnce(new Error("batch query failed"));
    const warn = vi.spyOn(logger, "warn");
    try {
      const { finished, context } = await execute(f);
      expect(context.paperclipIssueBatch).toBeUndefined();
      const full = String(context.paperclipTaskMarkdown);
      expect(full).toContain("Parent description canary");
      expect(full).not.toContain("Batched work packages");
      expect(full).not.toContain(child);
      expect((finished.resultJson as Record<string, unknown> | null)?.issueBatch).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ runId: finished.id, issueId: f.parentId }),
        "failed to load batched child issues; running the parent issue on its own",
      );
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("matches the label case-insensitively and caps children and description length", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_LABEL", "BATCH");
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_MAX_CHILDREN", "2");
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_MAX_DESCRIPTION_CHARS", "10");
    const f = await seed({ label: "batch" });
    const first = await f.child({ title: "First", description: "0123456789-tail-canary" });
    const second = await f.child({ title: "Second" });
    const third = await f.child({ title: "Third" });
    const { context } = await execute(f);
    expect(context.paperclipIssueBatch).toMatchObject({ omittedCount: 1, children: [{ id: first }, { id: second }] });
    const full = String(context.paperclipTaskMarkdown);
    expect(full).not.toContain(third);
    expect(full).toContain("1 more eligible child issue(s) were left for a later run");
    expect(full).toContain("0123456789");
    expect(full).not.toContain("tail-canary");
    expect(full).toContain("description was truncated");
  }, 60_000);

  it("keeps the admitted children when a run is recovered", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_LABEL", "batch");
    const f = await seed();
    const admitted = await f.child({ title: "Admitted package", status: "done" });
    await f.child({ title: "New package" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "running", issueId: f.parentId }).returning();
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const [issueRef] = await db.select().from(issues).where(eq(issues.id, f.parentId));
    const prepare = (context: Record<string, unknown>) => prepareHeartbeatTaskContext(db, {
      run, agent, task: { issueRef, issueContext: null, context, taskSession: null },
      policy: { recovering: true, trustPreset: { kind: "standard" }, experimentalInstanceSettings: {} },
      services: { issuesSvc: { getAncestors: async () => [] }, getPinnedSkillTestContext: async () => null },
    });
    const savedSnapshot = { version: 1, parentIssueId: f.parentId, label: "batch", omittedCount: 3,
      children: [{ id: admitted, identifier: null, title: "Admitted package", status: "todo", priority: "medium" }] };
    const recovered: Record<string, unknown> = { issueId: f.parentId, paperclipIssueBatch: savedSnapshot };
    const result = await prepare(recovered);
    expect(result.issueBatch).toMatchObject({ omittedCount: 3, children: [{ id: admitted, status: "done" }] });
    expect(String(recovered.paperclipTaskMarkdown)).toContain(admitted);

    const unbatched: Record<string, unknown> = { issueId: f.parentId };
    expect((await prepare(unbatched)).issueBatch).toBeNull();
    expect(unbatched.paperclipIssueBatch).toBeUndefined();
  }, 60_000);

  it("redacts the parent issue's secrets from batched child titles", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_BATCH_LABEL", "batch");
    const f = await seed();
    const secret = "parent-secret-canary";
    const priorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: priorRunId, companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "succeeded", contextSnapshot: { issueId: f.parentId } });
    await createRunSecretRedactionRegistry(db).register(f.companyId, priorRunId, secret);
    const child = await f.child({ title: `Rotate ${secret}` });
    const { finished, context } = await execute(f);
    expect(context.paperclipIssueBatch).toMatchObject({ children: [expect.objectContaining({ id: child })] });
    expect(JSON.stringify(context)).not.toContain(secret);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    const batchEvents = events.filter(event => event.eventType === "issue_batch");
    expect(batchEvents).toHaveLength(2);
    expect(JSON.stringify(batchEvents)).not.toContain(secret);
  }, 60_000);

  it("records batch outcomes only on a run in the given company", async () => {
    const f = await seed();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "succeeded", issueId: f.parentId }).returning();
    const snapshot = { version: 1 as const, parentIssueId: f.parentId, label: "batch", omittedCount: 0, children: [] };
    await recordIssueBatchOutcome(db, { companyId: randomUUID(), runId: run.id }, snapshot, []);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]?.resultJson).toBeNull();
    await recordIssueBatchOutcome(db, { companyId: f.companyId, runId: run.id }, snapshot, []);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]?.resultJson)
      .toMatchObject({ issueBatch: { parentIssueId: f.parentId, children: [] } });
  }, 60_000);
});
