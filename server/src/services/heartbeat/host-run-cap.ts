import { eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { agentHarnessType } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";

/**
 * Instance-wide cap on concurrently running local harness runs, across every
 * agent and company served by this process. Off unless
 * `PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS` or
 * `PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER` is set.
 *
 * Occupied slots are counted from `heartbeat_runs.status = 'running'`, so a
 * slot frees on every path that moves a run out of `running` (success,
 * failure, cancel, timeout, restart recovery) without separate bookkeeping.
 * In-flight claims hold an in-process reservation until their rows commit.
 */
export interface HostRunCapConfig {
  maxRuns: number | null;
  /** Sub-caps keyed by harness type (`codex_local`, `claude_local`, ...). */
  perHarness: Map<string, number>;
  /** When set, only these adapter or harness types count; otherwise every type except remote ones. */
  includedTypes: Set<string> | null;
}

/** Adapter types whose work runs on another host; they never use a local slot by default. */
export const HOST_RUN_CAP_REMOTE_ADAPTER_TYPES: ReadonlySet<string> = new Set([
  "http", "cursor_cloud", "hermes_gateway", "openclaw_gateway",
]);
export const HOST_RUN_CAP_RECHECK_MS = 30_000;

function readPositiveInteger(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function readList(value: string | undefined) {
  return (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

export function readHostRunCapConfig(env: NodeJS.ProcessEnv = process.env): HostRunCapConfig | null {
  const maxRuns = readPositiveInteger(env.PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS);
  const perHarness = new Map<string, number>();
  for (const entry of readList(env.PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER)) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const limit = readPositiveInteger(entry.slice(separator + 1));
    if (limit !== null) perHarness.set(entry.slice(0, separator).trim(), limit);
  }
  if (maxRuns === null && perHarness.size === 0) return null;
  const included = readList(env.PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_ADAPTERS);
  return { maxRuns, perHarness, includedTypes: included.length > 0 ? new Set(included) : null };
}

function harnessOf(adapterType: string, adapterConfig: unknown) {
  return agentHarnessType(adapterType, parseObject(adapterConfig));
}

/** The harness slot an agent's run uses, or null when the cap does not apply to it. */
export function hostRunCapKey(
  config: HostRunCapConfig,
  agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig">,
): string | null {
  const harness = harnessOf(agent.adapterType, agent.adapterConfig);
  if (config.includedTypes) {
    return config.includedTypes.has(agent.adapterType) || config.includedTypes.has(harness) ? harness : null;
  }
  return HOST_RUN_CAP_REMOTE_ADAPTER_TYPES.has(agent.adapterType) || HOST_RUN_CAP_REMOTE_ADAPTER_TYPES.has(harness)
    ? null
    : harness;
}

export interface HostRunCounts {
  total: number;
  byHarness: Map<string, number>;
}

export async function countRunningLocalRuns(db: Db, config: HostRunCapConfig): Promise<HostRunCounts> {
  const provider = sql<string | null>`${agents.adapterConfig} ->> 'provider'`;
  const acpxAgent = sql<string | null>`${agents.adapterConfig} ->> 'acpxAgent'`;
  const rows = await db
    .select({ adapterType: agents.adapterType, provider, acpxAgent, count: sql<number>`count(*)` })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(eq(heartbeatRuns.status, "running"))
    .groupBy(agents.adapterType, provider, acpxAgent);
  const counts: HostRunCounts = { total: 0, byHarness: new Map() };
  for (const row of rows) {
    const adapterConfig = { ...(row.provider !== null ? { provider: row.provider } : {}), ...(row.acpxAgent !== null ? { acpxAgent: row.acpxAgent } : {}) };
    const key = hostRunCapKey(config, { adapterType: row.adapterType, adapterConfig });
    if (key === null) continue;
    const count = Number(row.count ?? 0);
    counts.total += count;
    counts.byHarness.set(key, (counts.byHarness.get(key) ?? 0) + count);
  }
  return counts;
}

const pending = { total: 0, byHarness: new Map<string, number>() };
let reservationChain: Promise<unknown> = Promise.resolve();

function withReservationLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = reservationChain.then(fn, fn);
  reservationChain = next.catch(() => undefined);
  return next;
}

export interface HostRunCapRoom {
  available: number;
  limitedBy: "instance" | "harness" | null;
  running: number;
  limit: number | null;
}

/** Free slots for one harness, after running runs and in-flight claims. */
export function hostRunCapRoom(config: HostRunCapConfig, counts: HostRunCounts, key: string): HostRunCapRoom {
  let room: HostRunCapRoom = { available: Number.POSITIVE_INFINITY, limitedBy: null, running: counts.total, limit: null };
  if (config.maxRuns !== null) {
    const used = counts.total + pending.total;
    room = { available: Math.max(0, config.maxRuns - used), limitedBy: "instance", running: counts.total, limit: config.maxRuns };
  }
  const harnessLimit = config.perHarness.get(key);
  if (harnessLimit !== undefined) {
    const running = counts.byHarness.get(key) ?? 0;
    const available = Math.max(0, harnessLimit - running - (pending.byHarness.get(key) ?? 0));
    if (available < room.available) room = { available, limitedBy: "harness", running, limit: harnessLimit };
  }
  return room;
}

export type HostRunCountReader = (config: HostRunCapConfig) => Promise<HostRunCounts>;

export interface HostRunCapReservation {
  granted: number;
  room: HostRunCapRoom;
  /** Call once the claimed rows have committed (or the claim gave up). Idempotent. */
  release(): void;
}

/**
 * Atomically, within this process, count occupied slots and reserve up to
 * `requested` of the free ones for a claim that is about to commit.
 */
export function reserveHostRunSlots(
  config: HostRunCapConfig,
  key: string,
  requested: number,
  count: HostRunCountReader,
): Promise<HostRunCapReservation> {
  return withReservationLock(async () => {
    const room = hostRunCapRoom(config, await count(config), key);
    const granted = Math.max(0, Math.min(requested, room.available));
    pending.total += granted;
    pending.byHarness.set(key, (pending.byHarness.get(key) ?? 0) + granted);
    let released = false;
    return {
      granted,
      room,
      release() {
        if (released) return;
        released = true;
        pending.total -= granted;
        const left = (pending.byHarness.get(key) ?? 0) - granted;
        if (left > 0) pending.byHarness.set(key, left);
        else pending.byHarness.delete(key);
      },
    };
  });
}

/**
 * What a start attempt did. `claimed`: runs started. `idle`: the agent has
 * nothing it can run (no queued work, not invokable, gone), so it stops
 * waiting. `deferred`: work is still queued but was not started this time
 * (memory guard, per-agent slots, scheduling suppression, cap race), so it
 * keeps waiting.
 */
export type HostRunCapStartOutcome = "claimed" | "idle" | "deferred";

interface BlockedAgent {
  key: string;
  count: HostRunCountReader;
  /** Must not request a drain itself: the drain that calls it decides what runs next. */
  start: () => Promise<HostRunCapStartOutcome>;
}

const blocked = new Map<string, BlockedAgent & { registrations: number }>();
let draining: Promise<void> | null = null;
let drainRequested = false;
let recheckTimer: ReturnType<typeof setTimeout> | null = null;
/** Drain passes in a row that started nothing; past this the re-check timer takes over. */
const MAX_IDLE_DRAIN_PASSES = 5;

/**
 * Remember an agent whose queued work waits for a slot, so a freed slot starts
 * it. An agent already waiting keeps its place in line. `room` is omitted when
 * the agent yields to earlier waiters rather than finding the cap full.
 */
export function noteHostRunCapBlocked(agentId: string, entry: BlockedAgent & { room?: HostRunCapRoom }) {
  if (!blocked.has(agentId)) {
    if (entry.room) {
      logger.info(
        { agentId, harness: entry.key, limitedBy: entry.room.limitedBy, running: entry.room.running, limit: entry.room.limit },
        "host-wide concurrent run cap reached; queued runs will wait for a free slot",
      );
    } else {
      logger.info({ agentId, harness: entry.key }, "queued runs wait behind agents already waiting for a host run slot");
    }
  }
  const existing = blocked.get(agentId);
  if (existing) {
    Object.assign(existing, { key: entry.key, count: entry.count, start: entry.start });
    existing.registrations += 1;
  } else {
    blocked.set(agentId, { key: entry.key, count: entry.count, start: entry.start, registrations: 0 });
  }
  armRecheck();
}

/**
 * Whether another agent was already waiting for a slot this agent's run would
 * take. Starts outside the drain yield to such agents so a busy agent cannot
 * keep reclaiming the slot its own run just freed.
 */
export function hostRunCapHasEarlierWaiter(config: HostRunCapConfig, agentId: string, key: string): boolean {
  for (const [waitingId, entry] of blocked) {
    if (waitingId === agentId) return false;
    if (config.maxRuns !== null || (config.perHarness.has(key) && entry.key === key)) return true;
  }
  return false;
}

function armRecheck() {
  if (recheckTimer || blocked.size === 0) return;
  // A safety net for terminal paths that do not promote other agents' queues.
  recheckTimer = setTimeout(() => {
    recheckTimer = null;
    void requestHostRunCapDrain();
  }, HOST_RUN_CAP_RECHECK_MS);
  recheckTimer.unref?.();
}

/**
 * One pass over waiting agents, oldest first. An agent leaves the waiting list
 * only when its start claimed work or found nothing runnable; a deferred or
 * failed start keeps its place. Each agent is tried at most once per pass.
 */
async function drainOnce(): Promise<boolean> {
  const config = readHostRunCapConfig();
  if (!config) {
    blocked.clear();
    return false;
  }
  let progressed = false;
  for (const [agentId, entry] of [...blocked]) {
    if (blocked.get(agentId) !== entry) continue;
    try {
      if (hostRunCapRoom(config, await entry.count(config), entry.key).available <= 0) continue;
      const registrations = entry.registrations;
      const outcome = await entry.start();
      if (outcome === "deferred" || blocked.get(agentId) !== entry) continue;
      progressed = true;
      blocked.delete(agentId);
      // Still has work beyond the slots it got: wait again behind everyone else.
      if (entry.registrations !== registrations) blocked.set(agentId, entry);
    } catch (err) {
      logger.warn({ err, agentId }, "failed to start queued work after a host run slot freed; it stays queued");
    }
  }
  return progressed;
}

/**
 * Start agents that were waiting for a slot. Never awaited by the code that
 * frees a slot. A request that arrives during a pass (a slot freed, or a new
 * waiter) runs one more full pass; requests coalesce. Returns null when no
 * agent is waiting.
 */
export function requestHostRunCapDrain(): Promise<void> | null {
  if (blocked.size === 0) return null;
  if (draining) {
    drainRequested = true;
    return draining;
  }
  draining = (async () => {
    let idlePasses = 0;
    do {
      drainRequested = false;
      idlePasses = (await drainOnce()) ? 0 : idlePasses + 1;
    } while (drainRequested && blocked.size > 0 && idlePasses < MAX_IDLE_DRAIN_PASSES);
  })().finally(() => {
    draining = null;
    armRecheck();
  });
  return draining;
}

export function hostRunCapBlockedAgentIds(): string[] {
  return [...blocked.keys()];
}

/** Test helper: forget waiting agents and in-flight reservations. */
export function resetHostRunCapState() {
  blocked.clear();
  pending.total = 0;
  pending.byHarness.clear();
  drainRequested = false;
  if (recheckTimer) clearTimeout(recheckTimer);
  recheckTimer = null;
}
