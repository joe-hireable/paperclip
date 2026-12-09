import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";

export interface IssueUsageRollup {
  issueId: string;
  issueCount: number;
  runCount: number;
  modelCalls: number;
  compactions: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cacheHitPercent: number | null;
  costUsd: number | null;
  runtimeMs: number;
  reviewRounds: { issueId: string; changesRequestedCount: number; lastDecisionOutcome: string | null }[];
}

export async function issueUsageRollup(
  db: Db,
  companyId: string,
  rootIssueId: string,
): Promise<IssueUsageRollup> {
  const treeIds = await resolveIssueTree(db, companyId, rootIssueId);

  const [runStats, eventStats, reviewData] = await Promise.all([
    aggregateRunStats(db, companyId, treeIds),
    aggregateEventStats(db, companyId, treeIds),
    aggregateReviewRounds(db, companyId, treeIds),
  ]);

  const totalInput = runStats.inputTokens + runStats.cachedInputTokens;
  const cacheHitPercent = totalInput > 0
    ? Math.round(1000 * runStats.cachedInputTokens / totalInput) / 10
    : null;

  return {
    issueId: rootIssueId,
    issueCount: treeIds.length,
    runCount: runStats.runCount,
    modelCalls: eventStats.modelCalls,
    compactions: eventStats.compactions,
    inputTokens: runStats.inputTokens,
    cachedInputTokens: runStats.cachedInputTokens,
    outputTokens: runStats.outputTokens,
    cacheHitPercent,
    costUsd: runStats.costUsd,
    runtimeMs: runStats.runtimeMs,
    reviewRounds: reviewData,
  };
}

async function resolveIssueTree(db: Db, companyId: string, rootId: string): Promise<string[]> {
  const result = await db.execute(sql`
    WITH RECURSIVE tree(id) AS (
      SELECT ${issues.id} FROM ${issues}
      WHERE ${issues.companyId} = ${companyId} AND ${issues.id} = ${rootId}
      UNION ALL
      SELECT i.id FROM ${issues} i
      JOIN tree t ON i.parent_id = t.id
      WHERE i.company_id = ${companyId}
    )
    SELECT id FROM tree
  `);
  return (result as unknown as { id: string }[]).map(r => r.id);
}

async function aggregateRunStats(db: Db, companyId: string, issueIds: string[]) {
  if (!issueIds.length) return { runCount: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, runtimeMs: 0 };

  const rows = await db
    .select({
      runCount: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum((${heartbeatRuns.usageJson}->>'inputTokens')::bigint), 0)::bigint`,
      cachedInputTokens: sql<number>`coalesce(sum((${heartbeatRuns.usageJson}->>'cachedInputTokens')::bigint), 0)::bigint`,
      outputTokens: sql<number>`coalesce(sum((${heartbeatRuns.usageJson}->>'outputTokens')::bigint), 0)::bigint`,
      costUsd: sql<number | null>`sum((${heartbeatRuns.usageJson}->>'costUsdExact')::numeric)`,
      runtimeMs: sql<number>`coalesce(sum(extract(epoch from (coalesce(${heartbeatRuns.finishedAt}, now()) - ${heartbeatRuns.startedAt})) * 1000), 0)::double precision`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      sql`(
        ${inArray(heartbeatRuns.issueId, issueIds)}
        OR ${heartbeatRuns.nativeIssueId} IN (${sql.join(issueIds.map(id => sql`${id}`), sql`, `)})
        OR ${heartbeatRuns.contextSnapshot}->>'issueId' IN (${sql.join(issueIds.map(id => sql`${id}`), sql`, `)})
      )`,
    ));

  const row = rows[0];
  return {
    runCount: Number(row?.runCount ?? 0),
    inputTokens: Number(row?.inputTokens ?? 0),
    cachedInputTokens: Number(row?.cachedInputTokens ?? 0),
    outputTokens: Number(row?.outputTokens ?? 0),
    costUsd: row?.costUsd ? Number(row.costUsd) : null,
    runtimeMs: Number(row?.runtimeMs ?? 0),
  };
}

async function aggregateEventStats(db: Db, companyId: string, issueIds: string[]) {
  if (!issueIds.length) return { modelCalls: 0, compactions: 0 };

  const runIdSubquery = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    sql`(
      ${inArray(heartbeatRuns.issueId, issueIds)}
      OR ${heartbeatRuns.nativeIssueId} IN (${sql.join(issueIds.map(id => sql`${id}`), sql`, `)})
      OR ${heartbeatRuns.contextSnapshot}->>'issueId' IN (${sql.join(issueIds.map(id => sql`${id}`), sql`, `)})
    )`,
  ));

  const rows = await db
    .select({
      modelCalls: sql<number>`count(*) filter (where ${heartbeatRunEvents.eventType} = 'item.completed' and (${heartbeatRunEvents.payload}->'prpEvent'->'payload'->>'kind') = 'usage')::int`,
      compactions: sql<number>`count(distinct coalesce(${heartbeatRunEvents.payload}->'prpEvent'->'payload'->>'compactionId', ${heartbeatRunEvents.id}::text)) filter (where ${heartbeatRunEvents.eventType} = 'context.compacted')::int`,
    })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      inArray(heartbeatRunEvents.runId, runIdSubquery),
    ));

  return {
    modelCalls: Number(rows[0]?.modelCalls ?? 0),
    compactions: Number(rows[0]?.compactions ?? 0),
  };
}

async function aggregateReviewRounds(db: Db, companyId: string, issueIds: string[]) {
  if (!issueIds.length) return [];

  const rows = await db
    .select({
      id: issues.id,
      executionState: issues.executionState,
    })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      inArray(issues.id, issueIds),
      sql`${issues.executionState}->>'changesRequestedCount' is not null`,
    ));

  return rows.map(row => {
    const state = row.executionState as Record<string, unknown> | null;
    return {
      issueId: row.id,
      changesRequestedCount: Number(state?.changesRequestedCount ?? 0),
      lastDecisionOutcome: (state?.lastDecisionOutcome as string) ?? null,
    };
  });
}
