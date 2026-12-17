import { and, asc, eq, gt, isNotNull, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentRuntimeState, agents } from "@paperclipai/db";
import {
  agentHarnessType,
  readProviderRateLimits,
  type ProviderRateLimitProvider,
  type ProviderRateLimitSnapshot,
  type ProviderRateLimitWindow,
} from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";

/**
 * Pre-dispatch usage gate. Reads the provider rate-limit windows harnesses
 * already report (`agent_runtime_state.state_json.providerRateLimits`) and
 * holds new work while the account's fullest live window is at or above the
 * operator's threshold. Off unless `PAPERCLIP_USAGE_GATE_HOLD_PERCENT` or
 * `PAPERCLIP_USAGE_GATE_WARN_PERCENT` is set.
 */
export interface UsageGateConfig {
  holdPercent: number | null;
  warnPercent: number | null;
  /** Snapshots observed longer ago than this never hold work. */
  staleAfterMs: number;
  /**
   * Treat agents without an AI connection binding that report the same
   * provider in one company as one account (a shared host CLI login).
   */
  shareUnboundLogins: boolean;
}

export const USAGE_GATE_DEFAULT_STALE_MINUTES = 180;
/** A hold never schedules its re-check further out than the provider-limit wait does. */
export const USAGE_GATE_MAX_HOLD_MS = 24 * 60 * 60_000;
/** Reading account snapshots longer than this lets the run start without the gate. */
export const USAGE_GATE_READ_TIMEOUT_MS = 2_000;
const ACCOUNT_AGENTS_PAGE_SIZE = 200;

function readPercent(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) return null;
  return parsed;
}

export function readUsageGateConfig(env: NodeJS.ProcessEnv = process.env): UsageGateConfig | null {
  const holdPercent = readPercent(env.PAPERCLIP_USAGE_GATE_HOLD_PERCENT);
  let warnPercent = readPercent(env.PAPERCLIP_USAGE_GATE_WARN_PERCENT);
  if (holdPercent === null && warnPercent === null) return null;
  if (holdPercent !== null && warnPercent !== null && warnPercent >= holdPercent) warnPercent = null;
  const staleMinutes = Number(env.PAPERCLIP_USAGE_GATE_STALE_MINUTES);
  const shared = env.PAPERCLIP_USAGE_GATE_SHARE_UNBOUND_LOGINS?.trim().toLowerCase();
  return {
    holdPercent,
    warnPercent,
    staleAfterMs: (Number.isFinite(staleMinutes) && staleMinutes > 0 ? staleMinutes : USAGE_GATE_DEFAULT_STALE_MINUTES) * 60_000,
    shareUnboundLogins: shared === "true" || shared === "1" || shared === "yes",
  };
}

export type UsageGateScope = "agent" | "ai_connection" | "unbound_login";

export interface UsageGateAccount {
  scope: UsageGateScope;
  /** Company-scoped grouping key; never crosses companies. */
  key: string;
  provider: ProviderRateLimitProvider | null;
}

export interface UsageGateSnapshotSource {
  agentId: string;
  snapshot: ProviderRateLimitSnapshot;
}

export interface UsageGateObservation {
  windowId: string;
  windowLabel: string;
  usedPercent: number;
  resetsAt: string | null;
  observedAt: string;
  sourceAgentId: string;
}

export type UsageGateDecision =
  | { decision: "allow"; reason: "no_snapshot" | "stale" | "below_threshold"; observation: UsageGateObservation | null }
  | { decision: "warn"; threshold: number; observation: UsageGateObservation }
  | { decision: "hold"; threshold: number; observation: UsageGateObservation; retryAt: Date };

function harnessProvider(agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig">): ProviderRateLimitProvider | null {
  const harness = agentHarnessType(agent.adapterType, parseObject(agent.adapterConfig));
  if (harness === "claude_local") return "anthropic";
  if (harness === "codex_local") return "openai";
  return null;
}

/** Which provider account an agent's usage belongs to, as far as stored config can tell. */
export function resolveUsageGateAccount(
  agent: Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">,
  config: Pick<UsageGateConfig, "shareUnboundLogins">,
): UsageGateAccount {
  const binding = parseObject(parseObject(agent.runtimeConfig).aiConnection);
  const provider = harnessProvider(agent);
  const connectionId = typeof binding.connectionId === "string" ? binding.connectionId : null;
  if ((binding.mode === "shared" || binding.mode === "delegated") && connectionId) {
    return { scope: "ai_connection", key: `${agent.companyId}:connection:${connectionId}`, provider };
  }
  if (config.shareUnboundLogins && provider && Object.keys(binding).length === 0) {
    return { scope: "unbound_login", key: `${agent.companyId}:login:${provider}`, provider };
  }
  return { scope: "agent", key: `${agent.companyId}:agent:${agent.id}`, provider };
}

/** Stored snapshots for every agent that shares the account. */
export async function loadUsageGateSnapshots(
  db: Db,
  agent: Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">,
  account: UsageGateAccount,
  opts: { signal?: AbortSignal } = {},
): Promise<UsageGateSnapshotSource[]> {
  const select = (filter: SQL | undefined) => db
    .select({
      agentId: agents.id,
      adapterType: agents.adapterType,
      adapterConfig: agents.adapterConfig,
      runtimeConfig: agents.runtimeConfig,
      stateJson: agentRuntimeState.stateJson,
    })
    .from(agentRuntimeState)
    .innerJoin(agents, and(eq(agents.id, agentRuntimeState.agentId), eq(agents.companyId, agentRuntimeState.companyId)))
    .where(filter);
  type Row = Awaited<ReturnType<typeof select>>[number];
  const allPages = async (filter: SQL | undefined) => {
    const rows: Row[] = [];
    let after: string | null = null;
    for (;;) {
      opts.signal?.throwIfAborted();
      const page: Row[] = await select(and(filter, after ? gt(agents.id, after) : undefined))
        .orderBy(asc(agents.id))
        .limit(ACCOUNT_AGENTS_PAGE_SIZE);
      rows.push(...page);
      if (page.length < ACCOUNT_AGENTS_PAGE_SIZE) return rows;
      after = page[page.length - 1]!.agentId;
    }
  };
  const hasSnapshot = isNotNull(sql`${agentRuntimeState.stateJson} -> 'providerRateLimits'`);
  let rows: Row[];
  if (account.scope === "ai_connection") {
    const connectionId = account.key.slice(account.key.lastIndexOf(":") + 1);
    rows = await allPages(and(
      eq(agentRuntimeState.companyId, agent.companyId),
      hasSnapshot,
      sql`${agents.runtimeConfig} #>> '{aiConnection,connectionId}' = ${connectionId}`,
    ));
  } else if (account.scope === "unbound_login") {
    rows = (await allPages(and(
      eq(agentRuntimeState.companyId, agent.companyId),
      hasSnapshot,
      sql`coalesce(${agents.runtimeConfig} -> 'aiConnection', 'null'::jsonb) = 'null'::jsonb`,
    ))).filter((row) => harnessProvider(row) === account.provider);
  } else {
    rows = await select(and(
      eq(agentRuntimeState.companyId, agent.companyId),
      eq(agentRuntimeState.agentId, agent.id),
    ));
  }
  return rows.flatMap((row) => {
    const snapshot = readProviderRateLimits(row.stateJson);
    if (!snapshot) return [];
    if (account.provider && snapshot.provider !== account.provider) return [];
    return [{ agentId: row.agentId, snapshot }];
  });
}

function windowPercent(window: ProviderRateLimitWindow): number | null {
  if (window.usedPercent !== null) return window.usedPercent;
  return window.status === "rejected" ? 100 : null;
}

/**
 * Decide from the freshest account snapshots. Missing, stale, or rolled-over
 * data always allows work: the provider still enforces its own limit, and the
 * existing provider-limit wait handles a real refusal.
 */
export function evaluateUsageGate(
  sources: UsageGateSnapshotSource[],
  config: UsageGateConfig,
  now: Date,
): UsageGateDecision {
  const nowMs = now.getTime();
  if (sources.length === 0) return { decision: "allow", reason: "no_snapshot", observation: null };
  const fresh = sources.filter((source) => nowMs - Date.parse(source.snapshot.observedAt) <= config.staleAfterMs);
  if (fresh.length === 0) return { decision: "allow", reason: "stale", observation: null };
  let fullest: UsageGateObservation | null = null;
  for (const source of fresh) {
    for (const window of source.snapshot.windows) {
      const usedPercent = windowPercent(window);
      if (usedPercent === null) continue;
      if (window.resetsAt && Date.parse(window.resetsAt) <= nowMs) continue;
      if (fullest && fullest.usedPercent >= usedPercent) continue;
      fullest = {
        windowId: window.id,
        windowLabel: window.label,
        usedPercent,
        resetsAt: window.resetsAt,
        observedAt: source.snapshot.observedAt,
        sourceAgentId: source.agentId,
      };
    }
  }
  if (!fullest) return { decision: "allow", reason: "below_threshold", observation: null };
  if (config.holdPercent !== null && fullest.usedPercent >= config.holdPercent) {
    // Re-check when the window rolls over or the evidence goes stale, whichever
    // comes first; a stale re-check then fails open and lets a run report fresh data.
    const staleAtMs = Date.parse(fullest.observedAt) + config.staleAfterMs;
    const resetMs = fullest.resetsAt ? Date.parse(fullest.resetsAt) : Number.POSITIVE_INFINITY;
    const retryAtMs = Math.max(nowMs + 1000, Math.min(resetMs, staleAtMs, nowMs + USAGE_GATE_MAX_HOLD_MS));
    return { decision: "hold", threshold: config.holdPercent, observation: fullest, retryAt: new Date(retryAtMs) };
  }
  if (config.warnPercent !== null && fullest.usedPercent >= config.warnPercent) {
    return { decision: "warn", threshold: config.warnPercent, observation: fullest };
  }
  return { decision: "allow", reason: "below_threshold", observation: fullest };
}
