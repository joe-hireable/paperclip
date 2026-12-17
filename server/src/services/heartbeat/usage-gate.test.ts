import { describe, expect, it } from "vitest";
import { PROVIDER_RATE_LIMITS_SCHEMA, type ProviderRateLimitSnapshot } from "@paperclipai/shared";
import {
  USAGE_GATE_MAX_HOLD_MS,
  evaluateUsageGate,
  readUsageGateConfig,
  resolveUsageGateAccount,
  type UsageGateConfig,
} from "./usage-gate.js";

const now = new Date("2026-06-01T12:00:00.000Z");
const minutes = (count: number) => count * 60_000;
const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

function snapshot(windows: Array<Partial<ProviderRateLimitSnapshot["windows"][number]>>, observedAgoMs = minutes(5)): ProviderRateLimitSnapshot {
  return {
    schema: PROVIDER_RATE_LIMITS_SCHEMA,
    provider: "openai",
    windows: windows.map((window, index) => ({
      id: `w${index}`, label: `Window ${index}`, shortLabel: `w${index}`, windowMinutes: 300,
      usedPercent: null, resetsAt: null, status: null, ...window,
    })),
    credits: null,
    limitReached: null,
    observedAt: at(-observedAgoMs),
  };
}

const config: UsageGateConfig = { holdPercent: 90, warnPercent: 75, staleAfterMs: minutes(180), shareUnboundLogins: false };

describe("readUsageGateConfig", () => {
  it("is disabled unless a threshold is configured", () => {
    expect(readUsageGateConfig({})).toBeNull();
    expect(readUsageGateConfig({ PAPERCLIP_USAGE_GATE_HOLD_PERCENT: "" })).toBeNull();
    expect(readUsageGateConfig({ PAPERCLIP_USAGE_GATE_HOLD_PERCENT: "nope" })).toBeNull();
    expect(readUsageGateConfig({ PAPERCLIP_USAGE_GATE_HOLD_PERCENT: "0" })).toBeNull();
    expect(readUsageGateConfig({ PAPERCLIP_USAGE_GATE_HOLD_PERCENT: "101" })).toBeNull();
  });

  it("reads thresholds, staleness, and shared-login grouping", () => {
    expect(readUsageGateConfig({
      PAPERCLIP_USAGE_GATE_HOLD_PERCENT: "92.5",
      PAPERCLIP_USAGE_GATE_WARN_PERCENT: "80",
      PAPERCLIP_USAGE_GATE_STALE_MINUTES: "30",
      PAPERCLIP_USAGE_GATE_SHARE_UNBOUND_LOGINS: "true",
    })).toEqual({ holdPercent: 92.5, warnPercent: 80, staleAfterMs: minutes(30), shareUnboundLogins: true });
    expect(readUsageGateConfig({ PAPERCLIP_USAGE_GATE_WARN_PERCENT: "70" }))
      .toEqual({ holdPercent: null, warnPercent: 70, staleAfterMs: minutes(180), shareUnboundLogins: false });
  });

  it("drops a warning threshold that is not below the hold threshold", () => {
    expect(readUsageGateConfig({ PAPERCLIP_USAGE_GATE_HOLD_PERCENT: "80", PAPERCLIP_USAGE_GATE_WARN_PERCENT: "90" }))
      .toMatchObject({ holdPercent: 80, warnPercent: null });
  });
});

describe("evaluateUsageGate", () => {
  it("fails open without evidence", () => {
    expect(evaluateUsageGate([], config, now)).toEqual({ decision: "allow", reason: "no_snapshot", observation: null });
  });

  it("fails open on stale evidence even when it reports a full window", () => {
    const stale = snapshot([{ usedPercent: 100, resetsAt: at(minutes(60)) }], minutes(181));
    expect(evaluateUsageGate([{ agentId: "a", snapshot: stale }], config, now)).toMatchObject({ decision: "allow", reason: "stale" });
  });

  it("ignores windows that have already rolled over", () => {
    const rolled = snapshot([{ usedPercent: 99, resetsAt: at(-minutes(1)) }]);
    expect(evaluateUsageGate([{ agentId: "a", snapshot: rolled }], config, now)).toMatchObject({ decision: "allow", reason: "below_threshold" });
  });

  it("holds on the fullest live window until it resets", () => {
    const decision = evaluateUsageGate([{ agentId: "a", snapshot: snapshot([
      { id: "primary", label: "5-hour window", usedPercent: 40, resetsAt: at(minutes(30)) },
      { id: "secondary", label: "Weekly", usedPercent: 93, resetsAt: at(minutes(90)) },
    ]) }], config, now);
    expect(decision).toMatchObject({
      decision: "hold", threshold: 90,
      observation: { windowId: "secondary", windowLabel: "Weekly", usedPercent: 93, sourceAgentId: "a" },
    });
    expect(decision.decision === "hold" && decision.retryAt.toISOString()).toBe(at(minutes(90)));
  });

  it("re-checks a hold when its evidence would go stale before the window resets", () => {
    const decision = evaluateUsageGate([{ agentId: "a", snapshot: snapshot([{ usedPercent: 95, resetsAt: at(minutes(600)) }], minutes(60)) }], config, now);
    expect(decision.decision === "hold" && decision.retryAt.toISOString()).toBe(at(minutes(120)));
  });

  it("caps a long hold and treats a rejected window without a percentage as full", () => {
    const long = { ...config, staleAfterMs: minutes(7 * 24 * 60) };
    const decision = evaluateUsageGate([{ agentId: "a", snapshot: snapshot([{ status: "rejected", resetsAt: at(minutes(5 * 24 * 60)) }]) }], long, now);
    expect(decision).toMatchObject({ decision: "hold", observation: { usedPercent: 100 } });
    expect(decision.decision === "hold" && decision.retryAt.getTime()).toBe(now.getTime() + USAGE_GATE_MAX_HOLD_MS);
  });

  it("warns between the thresholds and allows below them", () => {
    const warn = evaluateUsageGate([{ agentId: "a", snapshot: snapshot([{ usedPercent: 80 }]) }], config, now);
    expect(warn).toMatchObject({ decision: "warn", threshold: 75, observation: { usedPercent: 80 } });
    expect(evaluateUsageGate([{ agentId: "a", snapshot: snapshot([{ usedPercent: 50 }]) }], config, now))
      .toMatchObject({ decision: "allow", reason: "below_threshold", observation: { usedPercent: 50 } });
    expect(evaluateUsageGate([{ agentId: "a", snapshot: snapshot([{ usedPercent: 99 }]) }], { ...config, holdPercent: null }, now))
      .toMatchObject({ decision: "warn" });
  });

  it("takes the fullest fresh window across every agent on the account", () => {
    const decision = evaluateUsageGate([
      { agentId: "stale", snapshot: snapshot([{ usedPercent: 100 }], minutes(500)) },
      { agentId: "low", snapshot: snapshot([{ usedPercent: 30 }]) },
      { agentId: "high", snapshot: snapshot([{ usedPercent: 91, resetsAt: at(minutes(10)) }]) },
    ], config, now);
    expect(decision).toMatchObject({ decision: "hold", observation: { sourceAgentId: "high", usedPercent: 91 } });
  });
});

describe("resolveUsageGateAccount", () => {
  const agent = { id: "agent-1", companyId: "company-1", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {} };

  it("groups agents bound to the same AI connection", () => {
    const bound = { ...agent, runtimeConfig: { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId: "conn-1", grantId: "grant-1" } } };
    expect(resolveUsageGateAccount(bound, config)).toEqual({ scope: "ai_connection", key: "company-1:connection:conn-1", provider: "openai" });
  });

  it("keeps unbound agents separate unless shared host logins are enabled", () => {
    expect(resolveUsageGateAccount(agent, config)).toEqual({ scope: "agent", key: "company-1:agent:agent-1", provider: "openai" });
    expect(resolveUsageGateAccount(agent, { shareUnboundLogins: true }))
      .toEqual({ scope: "unbound_login", key: "company-1:login:openai", provider: "openai" });
    const runner = { ...agent, adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude" } };
    expect(resolveUsageGateAccount(runner, { shareUnboundLogins: true })).toMatchObject({ scope: "unbound_login", provider: "anthropic" });
  });

  it("never shares an account for router, responsible-user, or unknown providers", () => {
    const shared = { shareUnboundLogins: true };
    expect(resolveUsageGateAccount({ ...agent, runtimeConfig: { aiConnection: { mode: "router" } } }, shared).scope).toBe("agent");
    expect(resolveUsageGateAccount({ ...agent, runtimeConfig: { aiConnection: { mode: "responsible_user", provider: "openai", method: "subscription" } } }, shared).scope).toBe("agent");
    expect(resolveUsageGateAccount({ ...agent, adapterType: "gemini_local" }, shared)).toMatchObject({ scope: "agent", provider: null });
  });
});
