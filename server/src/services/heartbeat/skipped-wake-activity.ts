import { and, eq, sql } from "drizzle-orm";
import { activityLog, type Db } from "@paperclipai/db";
import { logActivity } from "../activity-log.js";

const recentDedup = new Map<string, number>();
const DEDUP_TTL_MS = 3_600_000;

export function resetSkippedWakeDedup() {
  recentDedup.clear();
}

/**
 * Log an issue.wake_skipped activity entry, de-duplicated per issue+reason
 * per hour. Returns true when a new entry was written, false when suppressed.
 */
export async function logSkippedWakeActivity(
  db: Db,
  companyId: string,
  agentId: string,
  issueId: string,
  skipReason: string,
  source: string,
  triggerDetail?: string | null,
): Promise<boolean> {
  const hourKey = `${issueId}:${skipReason}:${new Date().toISOString().slice(0, 13)}`;
  if (recentDedup.has(hourKey)) return false;

  const [recent] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issueId),
    eq(activityLog.action, "issue.wake_skipped"),
    sql`${activityLog.details}->>'skipReason' = ${skipReason}`,
    sql`${activityLog.createdAt} >= now() - interval '1 hour'`,
  )).limit(1);

  if (recent) {
    recentDedup.set(hourKey, Date.now());
    return false;
  }

  await logActivity(db, {
    companyId, actorType: "system", actorId: "system", agentId, runId: null,
    action: "issue.wake_skipped", entityType: "issue", entityId: issueId,
    details: { skipReason, source, ...(triggerDetail ? { triggerDetail } : {}) },
  });
  recentDedup.set(hourKey, Date.now());
  return true;
}
