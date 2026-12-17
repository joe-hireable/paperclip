import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_RUN_CAP_RECHECK_MS,
  hostRunCapBlockedAgentIds,
  hostRunCapHasEarlierWaiter,
  hostRunCapKey,
  noteHostRunCapBlocked,
  readHostRunCapConfig,
  requestHostRunCapDrain,
  reserveHostRunSlots,
  resetHostRunCapState,
  type HostRunCapConfig,
  type HostRunCounts,
} from "./host-run-cap.js";

const counts = (total: number, byHarness: Record<string, number> = {}): HostRunCounts =>
  ({ total, byHarness: new Map(Object.entries(byHarness)) });
const cap = (maxRuns: number | null, perHarness: Record<string, number> = {}): HostRunCapConfig =>
  ({ maxRuns, perHarness: new Map(Object.entries(perHarness)), includedTypes: null });

afterEach(() => {
  resetHostRunCapState();
  vi.unstubAllEnvs();
});

describe("readHostRunCapConfig", () => {
  it("is disabled unless a cap is configured", () => {
    expect(readHostRunCapConfig({})).toBeNull();
    expect(readHostRunCapConfig({ PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS: "0" })).toBeNull();
    expect(readHostRunCapConfig({ PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS: "1.5" })).toBeNull();
    expect(readHostRunCapConfig({ PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER: "codex_local=x, =2" })).toBeNull();
  });

  it("reads the instance cap, harness sub-caps, and the counted types", () => {
    const config = readHostRunCapConfig({
      PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS: "4",
      PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER: "codex_local=2, claude_local = 1",
      PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_ADAPTERS: "codex_local,claude_local",
    });
    expect(config).toEqual({
      maxRuns: 4,
      perHarness: new Map([["codex_local", 2], ["claude_local", 1]]),
      includedTypes: new Set(["codex_local", "claude_local"]),
    });
    expect(readHostRunCapConfig({ PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER: "grok_local=3" }))
      .toMatchObject({ maxRuns: null, includedTypes: null });
  });
});

describe("hostRunCapKey", () => {
  it("keys runs by harness and skips remote adapters", () => {
    expect(hostRunCapKey(cap(2), { adapterType: "codex_local", adapterConfig: {} })).toBe("codex_local");
    expect(hostRunCapKey(cap(2), { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude" } })).toBe("claude_local");
    expect(hostRunCapKey(cap(2), { adapterType: "paperclip_runner", adapterConfig: {} })).toBe("codex_local");
    expect(hostRunCapKey(cap(2), { adapterType: "cursor_cloud", adapterConfig: {} })).toBeNull();
    expect(hostRunCapKey(cap(2), { adapterType: "http", adapterConfig: {} })).toBeNull();
  });

  it("skips a runner agent whose provider resolves to a remote harness", () => {
    for (const provider of ["http", "cursor_cloud", "hermes_gateway", "openclaw_gateway"]) {
      expect(hostRunCapKey(cap(2), { adapterType: "paperclip_runner", adapterConfig: { provider } })).toBeNull();
    }
    expect(hostRunCapKey(cap(2), { adapterType: "paperclip_runner", adapterConfig: { provider: "opencode" } })).toBe("opencode_local");
  });

  it("counts only the configured types when a list is set", () => {
    const config = { ...cap(2), includedTypes: new Set(["claude_local"]) };
    expect(hostRunCapKey(config, { adapterType: "codex_local", adapterConfig: {} })).toBeNull();
    expect(hostRunCapKey(config, { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude" } })).toBe("claude_local");
  });
});

describe("reserveHostRunSlots", () => {
  it("never grants more than the free slots to concurrent starters", async () => {
    const config = cap(3);
    let running = 1;
    const count = vi.fn(async () => counts(running));
    const results = await Promise.all([1, 2, 3].map(() => reserveHostRunSlots(config, "codex_local", 2, count)));
    expect(results.map(result => result.granted)).toEqual([2, 0, 0]);
    expect(results[1]!.room).toMatchObject({ available: 0, limitedBy: "instance", running: 1, limit: 3 });
    // The claim committed: the database now shows the runs and the reservation is dropped.
    running = 3;
    results[0]!.release();
    results[0]!.release();
    expect((await reserveHostRunSlots(config, "codex_local", 1, count)).granted).toBe(0);
    running = 2;
    expect((await reserveHostRunSlots(config, "codex_local", 5, count)).granted).toBe(1);
  });

  it("frees a reservation whose claim gave up", async () => {
    const config = cap(1);
    const count = async () => counts(0);
    const first = await reserveHostRunSlots(config, "codex_local", 1, count);
    expect((await reserveHostRunSlots(config, "codex_local", 1, count)).granted).toBe(0);
    first.release();
    expect((await reserveHostRunSlots(config, "codex_local", 1, count)).granted).toBe(1);
  });

  it("applies harness sub-caps alongside the instance cap", async () => {
    const config = cap(5, { claude_local: 1 });
    const count = async () => counts(2, { claude_local: 1, codex_local: 1 });
    expect(await reserveHostRunSlots(config, "claude_local", 1, count))
      .toMatchObject({ granted: 0, room: { limitedBy: "harness", running: 1, limit: 1 } });
    expect((await reserveHostRunSlots(config, "codex_local", 5, count)).granted).toBe(3);
    expect((await reserveHostRunSlots(cap(null, { claude_local: 2 }), "codex_local", 7, count)).granted).toBe(7);
  });

  it("keeps serving reservations after a count failure", async () => {
    const config = cap(1);
    await expect(reserveHostRunSlots(config, "codex_local", 1, async () => { throw new Error("db down"); })).rejects.toThrow("db down");
    expect((await reserveHostRunSlots(config, "codex_local", 1, async () => counts(0))).granted).toBe(1);
  });
});

describe("requestHostRunCapDrain", () => {
  it("starts a waiting agent once a slot frees, and only then", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    let running = 1;
    const start = vi.fn(async () => "claimed" as const);
    noteHostRunCapBlocked("agent-b", {
      key: "codex_local", count: async () => counts(running), start,
      room: { available: 0, limitedBy: "instance", running: 1, limit: 1 },
    });
    await requestHostRunCapDrain();
    expect(start).not.toHaveBeenCalled();
    expect(hostRunCapBlockedAgentIds()).toEqual(["agent-b"]);

    running = 0;
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledOnce();
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
  });

  it("forgets waiting agents when the cap is turned off", async () => {
    const start = vi.fn(async () => "claimed" as const);
    noteHostRunCapBlocked("agent-c", {
      key: "codex_local", count: async () => counts(5), start,
      room: { available: 0, limitedBy: "instance", running: 5, limit: 5 },
    });
    await requestHostRunCapDrain();
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });

  it("keeps draining other agents when one start fails", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "3");
    const room = { available: 0, limitedBy: "instance" as const, running: 3, limit: 3 };
    const failing = vi.fn(async () => { throw new Error("start failed"); });
    const healthy = vi.fn(async () => "claimed" as const);
    noteHostRunCapBlocked("agent-d", { key: "codex_local", count: async () => counts(0), start: failing, room });
    noteHostRunCapBlocked("agent-e", { key: "codex_local", count: async () => counts(0), start: healthy, room });
    await requestHostRunCapDrain();
    expect(failing).toHaveBeenCalledOnce();
    expect(healthy).toHaveBeenCalledOnce();
    expect(hostRunCapBlockedAgentIds()).toEqual(["agent-d"]);
  });

  const freeRoom = { available: 0, limitedBy: "instance" as const, running: 1, limit: 1 };

  it("is a no-op when nobody is waiting", () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    expect(requestHostRunCapDrain()).toBeNull();
  });

  it("counts with the configuration current at drain time", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const count = vi.fn(async (_config: HostRunCapConfig) => counts(1));
    const start = vi.fn(async () => "claimed" as const);
    noteHostRunCapBlocked("agent-j", { key: "codex_local", count, start, room: freeRoom });
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "2");
    await requestHostRunCapDrain();
    expect(count).toHaveBeenCalledWith(expect.objectContaining({ maxRuns: 2 }));
    expect(start).toHaveBeenCalledOnce();
  });

  it("keeps an agent waiting when its start is refused, and retries it on the re-check timer", async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
      const outcomes: Array<"deferred" | "claimed"> = ["deferred", "claimed"];
      const start = vi.fn(async () => outcomes.shift()!);
      noteHostRunCapBlocked("agent-f", { key: "codex_local", count: async () => counts(0), start, room: freeRoom });
      await requestHostRunCapDrain();
      expect(start).toHaveBeenCalledOnce();
      expect(hostRunCapBlockedAgentIds()).toEqual(["agent-f"]);

      await vi.advanceTimersByTimeAsync(HOST_RUN_CAP_RECHECK_MS);
      expect(start).toHaveBeenCalledTimes(2);
      expect(hostRunCapBlockedAgentIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an agent waiting when its start throws, and retries it on the re-check timer", async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
      const start = vi.fn()
        .mockRejectedValueOnce(new Error("database unavailable"))
        .mockResolvedValueOnce("claimed");
      noteHostRunCapBlocked("agent-g", { key: "codex_local", count: async () => counts(0), start, room: freeRoom });
      await requestHostRunCapDrain();
      expect(start).toHaveBeenCalledOnce();
      expect(hostRunCapBlockedAgentIds()).toEqual(["agent-g"]);

      await vi.advanceTimersByTimeAsync(HOST_RUN_CAP_RECHECK_MS);
      expect(start).toHaveBeenCalledTimes(2);
      expect(hostRunCapBlockedAgentIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs another pass at once when a slot frees during a pass", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const outcomes: Array<"deferred" | "claimed"> = ["deferred", "claimed"];
    const start = vi.fn(async () => {
      // Another agent's run finishes while this start is refused.
      if (outcomes.length === 2) void requestHostRunCapDrain();
      return outcomes.shift()!;
    });
    noteHostRunCapBlocked("agent-k", { key: "codex_local", count: async () => counts(0), start, room: freeRoom });
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledTimes(2);
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
  });

  it("stops repeating passes that start nothing", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const start = vi.fn(async () => {
      void requestHostRunCapDrain();
      return "deferred" as const;
    });
    noteHostRunCapBlocked("agent-l", { key: "codex_local", count: async () => counts(0), start, room: freeRoom });
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledTimes(5);
    expect(hostRunCapBlockedAgentIds()).toEqual(["agent-l"]);
  });

  it("tries waiting agents oldest first and falls back when an earlier one defers", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    let running = 0;
    const order: string[] = [];
    const refused = vi.fn(async () => { order.push("first"); return "deferred" as const; });
    const accepted = vi.fn(async () => { order.push("second"); running = 1; return "claimed" as const; });
    const later = vi.fn(async () => { order.push("third"); return "claimed" as const; });
    const count = async () => counts(running);
    noteHostRunCapBlocked("agent-m", { key: "codex_local", count, start: refused, room: freeRoom });
    noteHostRunCapBlocked("agent-n", { key: "codex_local", count, start: accepted, room: freeRoom });
    noteHostRunCapBlocked("agent-o", { key: "codex_local", count, start: later, room: freeRoom });
    await requestHostRunCapDrain();
    expect(order).toEqual(["first", "second"]);
    expect(hostRunCapBlockedAgentIds()).toEqual(["agent-m", "agent-o"]);
  });

  it("stops waiting for an agent with nothing runnable", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const start = vi.fn(async () => "idle" as const);
    noteHostRunCapBlocked("agent-h", { key: "codex_local", count: async () => counts(0), start, room: freeRoom });
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledOnce();
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
  });

  it("moves an agent that got some of its slots behind the other waiters", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    let running = 0;
    const count = async () => counts(running);
    const again = vi.fn(async () => "claimed" as const);
    const start = vi.fn(async () => {
      running = 1;
      noteHostRunCapBlocked("agent-i", { key: "codex_local", count, start: again, room: freeRoom });
      return "claimed" as const;
    });
    const other = vi.fn(async () => "claimed" as const);
    noteHostRunCapBlocked("agent-i", { key: "codex_local", count, start, room: freeRoom });
    noteHostRunCapBlocked("agent-p", { key: "codex_local", count, start: other, room: freeRoom });
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledOnce();
    expect(again).not.toHaveBeenCalled();
    expect(hostRunCapBlockedAgentIds()).toEqual(["agent-p", "agent-i"]);
  });
});

describe("hostRunCapHasEarlierWaiter", () => {
  const fullRoom = { available: 0, limitedBy: "instance" as const, running: 1, limit: 1 };
  const entry = (key: string) => ({ key, count: async () => counts(0), start: async () => "claimed" as const, room: fullRoom });

  it("yields to any earlier waiter under an instance cap, and never to later ones", () => {
    noteHostRunCapBlocked("waiting", entry("claude_local"));
    expect(hostRunCapHasEarlierWaiter(cap(1), "fresh", "codex_local")).toBe(true);
    expect(hostRunCapHasEarlierWaiter(cap(1), "waiting", "claude_local")).toBe(false);
    noteHostRunCapBlocked("fresh", entry("codex_local"));
    expect(hostRunCapHasEarlierWaiter(cap(1), "fresh", "codex_local")).toBe(true);
  });

  it("under harness sub-caps only, yields only to waiters on the same capped harness", () => {
    noteHostRunCapBlocked("waiting", entry("claude_local"));
    expect(hostRunCapHasEarlierWaiter(cap(null, { claude_local: 1 }), "fresh", "codex_local")).toBe(false);
    expect(hostRunCapHasEarlierWaiter(cap(null, { claude_local: 1 }), "fresh", "claude_local")).toBe(true);
    expect(hostRunCapHasEarlierWaiter(cap(null, { codex_local: 1 }), "fresh", "claude_local")).toBe(false);
  });

  it("is false with nobody waiting", () => {
    expect(hostRunCapHasEarlierWaiter(cap(1), "fresh", "codex_local")).toBe(false);
  });
});
