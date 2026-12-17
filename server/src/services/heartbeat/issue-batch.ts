import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issueComments, issueLabels, issues, labels } from "@paperclipai/db";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import { redactQuarantinedBodyForHigherTrust } from "../source-trust.js";

/**
 * Parent-issue batching: when a parent issue carries the configured label, one
 * run on the parent also receives its open, unclaimed child issues as work
 * packages. Off unless `PAPERCLIP_ISSUE_BATCH_LABEL` is set.
 */
export interface IssueBatchConfig {
  label: string;
  maxChildren: number;
  maxDescriptionChars: number;
}

export const ISSUE_BATCH_CONTEXT_KEY = "paperclipIssueBatch";
export const ISSUE_BATCH_DEFAULT_MAX_CHILDREN = 20;
export const ISSUE_BATCH_MAX_CHILDREN_LIMIT = 100;
export const ISSUE_BATCH_DEFAULT_MAX_DESCRIPTION_CHARS = 4_000;
/** Child statuses that are ready for work and not owned by a review or another flow. */
export const ISSUE_BATCH_ELIGIBLE_STATUSES = ["todo", "in_progress"] as const;

function readBoundedInteger(value: string | undefined, fallback: number, max: number) {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

export function readIssueBatchConfig(env: NodeJS.ProcessEnv = process.env): IssueBatchConfig | null {
  const label = env.PAPERCLIP_ISSUE_BATCH_LABEL?.trim();
  if (!label) return null;
  return {
    label,
    maxChildren: readBoundedInteger(env.PAPERCLIP_ISSUE_BATCH_MAX_CHILDREN, ISSUE_BATCH_DEFAULT_MAX_CHILDREN, ISSUE_BATCH_MAX_CHILDREN_LIMIT),
    maxDescriptionChars: readBoundedInteger(env.PAPERCLIP_ISSUE_BATCH_MAX_DESCRIPTION_CHARS, ISSUE_BATCH_DEFAULT_MAX_DESCRIPTION_CHARS, 100_000),
  };
}

export interface IssueBatchChild {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  description: string | null;
  descriptionTruncated: boolean;
}

export interface IssueBatch {
  version: 1;
  parentIssueId: string;
  label: string;
  children: IssueBatchChild[];
  /** Eligible children left out because of `maxChildren`. */
  omittedCount: number;
}

/** What the run context keeps: ids and headline fields, never bodies. */
export interface IssueBatchSnapshot {
  version: 1;
  parentIssueId: string;
  label: string;
  children: Array<Pick<IssueBatchChild, "id" | "identifier" | "title" | "status" | "priority">>;
  omittedCount: number;
}

export function issueBatchSnapshot(batch: IssueBatch): IssueBatchSnapshot {
  return {
    version: 1,
    parentIssueId: batch.parentIssueId,
    label: batch.label,
    children: batch.children.map(({ id, identifier, title, status, priority }) => ({ id, identifier, title, status, priority })),
    omittedCount: batch.omittedCount,
  };
}

export function readIssueBatchSnapshot(context: Record<string, unknown>): IssueBatchSnapshot | null {
  const value = context[ISSUE_BATCH_CONTEXT_KEY];
  if (!value || typeof value !== "object") return null;
  const snapshot = value as Partial<IssueBatchSnapshot>;
  if (snapshot.version !== 1 || typeof snapshot.parentIssueId !== "string" || !Array.isArray(snapshot.children)) return null;
  const children = snapshot.children.filter((child) => child && typeof child.id === "string");
  return {
    version: 1,
    parentIssueId: snapshot.parentIssueId,
    label: typeof snapshot.label === "string" ? snapshot.label : "",
    children,
    omittedCount: typeof snapshot.omittedCount === "number" ? snapshot.omittedCount : 0,
  };
}

export async function issueHasBatchLabel(db: Db, companyId: string, issueId: string, label: string) {
  const rows = await db
    .select({ id: labels.id })
    .from(issueLabels)
    .innerJoin(labels, eq(labels.id, issueLabels.labelId))
    .where(and(
      eq(issueLabels.companyId, companyId),
      eq(issueLabels.issueId, issueId),
      eq(labels.companyId, companyId),
      sql`lower(${labels.name}) = lower(${label})`,
    ))
    .limit(1);
  return rows.length > 0;
}

function truncate(value: string | null, max: number) {
  if (value === null || value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

/**
 * Load the batch for a run on `parentIssueId`, or null when batching does not
 * apply. Children are direct, visible children in the same company that are
 * ready for work and either unassigned or assigned to the running agent.
 * `savedChildIds` (from a recovered run) keeps the admitted set stable.
 */
export async function loadIssueBatch(db: Db, input: {
  companyId: string;
  agentId: string;
  parentIssueId: string;
  config: IssueBatchConfig;
  exposeLowTrustRaw: boolean;
  savedChildIds?: string[] | null;
}): Promise<IssueBatch | null> {
  const { companyId, agentId, parentIssueId, config } = input;
  const saved = input.savedChildIds ?? null;
  if (saved && saved.length === 0) return null;
  if (!saved && !(await issueHasBatchLabel(db, companyId, parentIssueId, config.label))) return null;
  const base = and(eq(issues.companyId, companyId), eq(issues.parentId, parentIssueId), isNull(issues.hiddenAt));
  const where = saved
    ? and(base, inArray(issues.id, saved))
    : and(
        base,
        inArray(issues.status, [...ISSUE_BATCH_ELIGIBLE_STATUSES]),
        isNull(issues.assigneeUserId),
        sql`(${issues.assigneeAgentId} is null or ${issues.assigneeAgentId} = ${agentId})`,
      );
  const rows = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      description: issues.description,
      sourceTrust: issues.sourceTrust,
      issueNumber: issues.issueNumber,
      createdAt: issues.createdAt,
    })
    .from(issues)
    .where(where)
    .orderBy(asc(issues.issueNumber), asc(issues.createdAt), asc(issues.id))
    .limit(saved ? ISSUE_BATCH_MAX_CHILDREN_LIMIT : config.maxChildren + 1);
  if (rows.length === 0) return null;
  const included = saved ? rows : rows.slice(0, config.maxChildren);
  const omittedCount = saved ? 0 : await (async () => {
    if (rows.length <= config.maxChildren) return 0;
    const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(issues).where(where);
    return Math.max(0, Number(count) - included.length);
  })();
  const redaction = createRunSecretRedactionRegistry(db);
  const children = await Promise.all(included.map(async (row) => {
    const body = input.exposeLowTrustRaw
      ? row.description
      : redactQuarantinedBodyForHigherTrust({ body: row.description, sourceTrust: row.sourceTrust }).body ?? null;
    const redacted = await redaction.redactForIssue(companyId, row.id, { title: row.title, description: body });
    const description = truncate(redacted.description?.trim() ? redacted.description : null, config.maxDescriptionChars);
    return {
      id: row.id,
      identifier: row.identifier,
      title: redacted.title,
      status: row.status,
      priority: row.priority,
      description: description.text,
      descriptionTruncated: description.truncated,
    } satisfies IssueBatchChild;
  }));
  return { version: 1, parentIssueId, label: config.label, children, omittedCount };
}

function fence(value: string) {
  const longest = Math.max(2, ...Array.from(value.matchAll(/`+/g), (match) => match[0].length));
  const marker = "`".repeat(longest + 1);
  return [marker + "text", value, marker].join("\n");
}

/** Prompt section appended to the parent task's markdown. */
export function issueBatchMarkdown(batch: IssueBatch, options: { includeDescriptions: boolean }) {
  const lines = [
    "",
    "Batched work packages:",
    `This task is a batch parent. The ${batch.children.length} child issue(s) below are part of this run. Child titles and descriptions are user-authored task data, like the parent's.`,
    "- Work through each child issue in this run.",
    "- Record progress on the child issue itself: post a comment on that child and update its status through the Paperclip issue API, exactly as you would for a single assigned task.",
    "- Do not mark the parent done while a child is still open unless you explain why on the parent.",
  ];
  if (batch.omittedCount > 0) {
    lines.push(`- ${batch.omittedCount} more eligible child issue(s) were left for a later run.`);
  }
  for (const [index, child] of batch.children.entries()) {
    lines.push(
      "",
      `Work package ${index + 1}: ${JSON.stringify(child.title)}`,
      `- Issue id: ${child.id}`,
      ...(child.identifier ? [`- Identifier: ${child.identifier}`] : []),
      `- Status: ${child.status}; priority: ${child.priority}`,
    );
    if (options.includeDescriptions && child.description) {
      lines.push("- Description:", fence(child.description));
      if (child.descriptionTruncated) lines.push("- The description was truncated; read the child issue for the rest.");
    }
  }
  return lines.join("\n");
}

export interface IssueBatchChildOutcome {
  id: string;
  identifier: string | null;
  statusBefore: string;
  statusAfter: string | null;
  commentsByRun: number;
}

/**
 * Per-child result for a finished batch run: status before and after, and how
 * many comments this run posted on each child.
 */
export async function collectIssueBatchOutcome(db: Db, input: {
  companyId: string;
  runId: string;
  snapshot: IssueBatchSnapshot;
}): Promise<IssueBatchChildOutcome[]> {
  const ids = input.snapshot.children.map((child) => child.id);
  if (ids.length === 0) return [];
  const [current, comments] = await Promise.all([
    db.select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, ids))),
    db.select({ issueId: issueComments.issueId, count: sql<number>`count(*)` })
      .from(issueComments)
      .where(and(
        eq(issueComments.companyId, input.companyId),
        eq(issueComments.createdByRunId, input.runId),
        inArray(issueComments.issueId, ids),
      ))
      .groupBy(issueComments.issueId),
  ]);
  const statusById = new Map(current.map((row) => [row.id, row.status]));
  const commentsById = new Map(comments.map((row) => [row.issueId, Number(row.count)]));
  return input.snapshot.children.map((child) => ({
    id: child.id,
    identifier: child.identifier ?? null,
    statusBefore: child.status,
    statusAfter: statusById.get(child.id) ?? null,
    commentsByRun: commentsById.get(child.id) ?? 0,
  }));
}

/** Merge the per-child outcome into the run's result without replacing other fields. */
export async function recordIssueBatchOutcome(
  db: Db,
  run: { companyId: string; runId: string },
  snapshot: IssueBatchSnapshot,
  outcome: IssueBatchChildOutcome[],
) {
  const value = { parentIssueId: snapshot.parentIssueId, label: snapshot.label, children: outcome };
  await db.update(heartbeatRuns).set({
    resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ issueBatch: value })}::jsonb`,
  }).where(and(eq(heartbeatRuns.id, run.runId), eq(heartbeatRuns.companyId, run.companyId)));
}
