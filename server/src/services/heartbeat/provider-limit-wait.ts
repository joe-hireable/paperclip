import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { agentProviderLimitCooldown } from "../native-runtime/native-startup-retry.js";
import { parseObject } from "../../adapters/utils.js";
import {
  evaluateUsageGate,
  loadUsageGateSnapshots,
  USAGE_GATE_READ_TIMEOUT_MS,
  readUsageGateConfig,
  resolveUsageGateAccount,
  type UsageGateAccount,
  type UsageGateConfig,
  type UsageGateObservation,
} from "./usage-gate.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

/** Rejects after `ms` and aborts the signal handed to `work`, so it can stop early. */
async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number, message: string): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(message);
      controller.abort(err);
      reject(err);
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ProviderLimitWaitDependencies {
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "info" | "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
}

export interface ProviderLimitWaitOptions {
  /** Defaults to reading the environment on every check, so operators can change it without a restart. */
  readUsageGateConfig?: () => UsageGateConfig | null;
}

interface ProviderLimitHold {
  resetAt: Date;
  resetReported: boolean;
  category: string;
  sourceRunId: string | null;
  message: string;
  waitingEvent: string;
  unscheduledEvent: string;
  eventPayload: Record<string, unknown>;
  resultDetail: Record<string, unknown>;
  cancellationReason: string;
}

function usageGatePayload(account: UsageGateAccount, threshold: number, observation: UsageGateObservation) {
  return {
    scope: account.scope,
    window: observation.windowId,
    windowLabel: observation.windowLabel,
    usedPercent: observation.usedPercent,
    threshold,
    resetsAt: observation.resetsAt,
    observedAt: observation.observedAt,
    sourceAgentId: observation.sourceAgentId,
  };
}

/** Holds new work while the agent's provider account is out of allowance. */
export function createProviderLimitWait(db: Db, deps: ProviderLimitWaitDependencies, options: ProviderLimitWaitOptions = {}) {
  const {
    setRunStatusIfRunning, setWakeupStatus, appendRunEvent, scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote, finalizeAgentStatus,
  } = deps;
  const usageGateConfig = options.readUsageGateConfig ?? (() => readUsageGateConfig());

  async function deferRun(run: HeartbeatRun, agent: Agent, hold: ProviderLimitHold, now: Date): Promise<boolean> {
    const resetAt = hold.resetAt.toISOString();
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      error: hold.message, errorCode: "provider_limit_wait", finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: {
          resetAt, resetReported: hold.resetReported, category: hold.category,
          sourceRunId: hold.sourceRunId, actionUrl: `/agents/${agent.id}/runtime`,
          ...hold.resultDetail,
        },
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: hold.cancellationReason, recordedAt: now.toISOString(),
        },
        retryAt: resetAt,
      },
    });
    if (!cancelled.updated) return true;
    const deferred = cancelled.run ?? run;
    // The cancellation is committed. From here the wake must either gain its
    // retry or release its task lock; diagnostics never decide that.
    let scheduled = false;
    try {
      // Scheduling is idempotent per source run, so one more attempt is safe.
      for (let attempt = 1; attempt <= 2 && !scheduled; attempt += 1) {
        try {
          // Each wait is one retry at the reset; evidence expires within a day.
          const retry = await scheduleBoundedRetryForRun(deferred, agent, {
            now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: "provider_limit_retry",
            maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1,
            delayMs: Math.max(1000, hold.resetAt.getTime() - now.getTime() + 1000),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the provider limit retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: scheduled ? hold.waitingEvent : hold.unscheduledEvent,
        payload: { ...hold.eventPayload, retryScheduled: scheduled },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the provider limit wait"));
      await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: hold.message })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to settle the provider limit wakeup"));
    } finally {
      try {
        if (!scheduled) await releaseIssueExecutionAndPromote(deferred);
      } finally {
        await finalizeAgentStatus(run.agentId, "cancelled");
      }
    }
    return true;
  }

  /**
   * Opt-in threshold check on the account's reported usage windows. Read
   * failures and missing or stale data never stop work.
   */
  async function usageGateHold(run: HeartbeatRun, agent: Agent, now: Date): Promise<ProviderLimitHold | null> {
    const config = usageGateConfig();
    if (!config) return null;
    const account = resolveUsageGateAccount(agent, config);
    let decision;
    try {
      decision = evaluateUsageGate(
        await withTimeout(
          (signal) => loadUsageGateSnapshots(db, agent, account, { signal }),
          USAGE_GATE_READ_TIMEOUT_MS,
          "usage gate snapshot read timed out",
        ),
        config,
        now,
      );
    } catch (err) {
      logger.warn({ err, runId: run.id }, "usage gate evidence unavailable before dispatch");
      return null;
    }
    if (decision.decision === "allow") return null;
    const payload = usageGatePayload(account, decision.threshold, decision.observation);
    const usage = `${decision.observation.windowLabel} usage is ${decision.observation.usedPercent}%`;
    if (decision.decision === "warn") {
      logger.info({ runId: run.id, agentId: agent.id, ...payload }, "provider usage is above the usage gate warning threshold");
      await appendRunEvent(run, {
        eventType: "usage_gate", stream: "system", level: "warn",
        message: `${usage}, at or above the ${decision.threshold}% warning threshold; starting work`,
        payload: { decision: "warn", ...payload },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the usage gate warning"));
      return null;
    }
    const resetAt = decision.retryAt.toISOString();
    logger.info({ runId: run.id, agentId: agent.id, retryAt: resetAt, ...payload }, "usage gate is holding new work");
    return {
      resetAt: decision.retryAt,
      resetReported: decision.observation.resetsAt !== null,
      category: "usage_gate",
      sourceRunId: null,
      message: `${usage}, at or above the ${decision.threshold}% hold threshold. Paperclip will re-check at ${resetAt} and start this work when usage allows.`,
      waitingEvent: `${usage} (hold threshold ${decision.threshold}%); waiting until ${resetAt} before starting work`,
      unscheduledEvent: `${usage} (hold threshold ${decision.threshold}%); this wake could not schedule its re-check and released the task`,
      eventPayload: { decision: "hold", resetAt, ...payload },
      resultDetail: { usageGate: payload },
      cancellationReason: "Waiting for provider usage to fall below the usage gate threshold",
    };
  }

  /**
   * An agent whose provider account recently reported an exhausted allowance
   * would fail new work the same way. Before any workspace or provider work,
   * hold the wake until the reported reset and retry it then. A manual run, a
   * recovering run, a conversation turn, and pool routing (which selects
   * another account) still start, so an operator can always test a repair.
   */
  async function deferRunForProviderLimit(
    run: HeartbeatRun,
    agent: Agent,
    options: { resumingAdmittedRun: boolean; conversation: boolean },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun || options.conversation) return false;
    if (run.invocationSource === "on_demand" && run.triggerDetail === "manual") return false;
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode === "router") return false;
    const now = new Date();
    const cooldown = await agentProviderLimitCooldown(db, {
      companyId: run.companyId, agentId: run.agentId, runId: run.id, now,
    }).catch((err: unknown) => {
      // Missing evidence must not stop work; the provider still reports its own limit.
      logger.warn({ err, runId: run.id }, "provider limit evidence unavailable before dispatch");
      return null;
    });
    if (!cooldown) {
      const hold = await usageGateHold(run, agent, now);
      return hold ? deferRun(run, agent, hold, now) : false;
    }
    const resetAt = cooldown.resetAt.toISOString();
    return deferRun(run, agent, {
      ...cooldown,
      message: `The provider usage limit for this agent is expected to reset at ${resetAt}${
        cooldown.resetReported ? "" : " (no reset time was reported, so Paperclip waits one hour)"
      }. Paperclip will start this work then.`,
      waitingEvent: `Waiting for the provider usage limit to reset at ${resetAt} before starting work`,
      unscheduledEvent: `The provider usage limit resets at ${resetAt}; this wake could not schedule its retry and released the task`,
      eventPayload: { resetAt, resetReported: cooldown.resetReported, category: cooldown.category, sourceRunId: cooldown.sourceRunId },
      resultDetail: {},
      cancellationReason: "Waiting for the agent's provider usage limit to reset",
    }, now);
  }

  return { deferRunForProviderLimit };
}
