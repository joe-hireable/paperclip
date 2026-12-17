import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_RUN_CAP_RECHECK_MS,
  hostRunCapBlockedAgentIds,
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

  it("keeps an agent waiting when its start is refused, and retries it on the re-check timer", async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
      const outcomes: Array<"deferred" | "claimed"> = ["deferred", "claimed"];
      const start = vi.fn(async () => {
        // A start triggers another drain request from its own queue pass.
        void requestHostRunCapDrain();
        return outcomes.shift()!;
      });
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

  it("stops waiting for an agent with nothing runnable", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const start = vi.fn(async () => "idle" as const);
    noteHostRunCapBlocked("agent-h", { key: "codex_local", count: async () => counts(0), start, room: freeRoom });
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledOnce();
    expect(hostRunCapBlockedAgentIds()).toEqual([]);
  });

  it("keeps an agent that registered again while starting (partial grant)", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS", "1");
    const count = async () => counts(0);
    const again = vi.fn(async () => "claimed" as const);
    const start = vi.fn(async () => {
      noteHostRunCapBlocked("agent-i", { key: "codex_local", count: async () => counts(1), start: again, room: freeRoom });
      return "claimed" as const;
    });
    noteHostRunCapBlocked("agent-i", { key: "codex_local", count, start, room: freeRoom });
    await requestHostRunCapDrain();
    expect(start).toHaveBeenCalledOnce();
    expect(again).not.toHaveBeenCalled();
    expect(hostRunCapBlockedAgentIds()).toEqual(["agent-i"]);
  });
});
