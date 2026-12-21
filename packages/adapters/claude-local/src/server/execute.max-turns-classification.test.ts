import { beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";

// Tool output the agent itself printed. It carries the literal phrase the
// model-not-found detector scans for, but the provider never returned it.
const POISONED_TOOL_OUTPUT =
  'execute.ts:1199: : failed && isClaudeModelNotFoundError({ ... ? "model_not_found"';

function buildProcResult(resultEvent: Record<string, unknown>, extraStdout = "") {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
      ...(extraStdout
        ? [
            JSON.stringify({
              type: "assistant",
              session_id: "claude-session-1",
              message: { content: [{ type: "text", text: extraStdout }] },
            }),
          ]
        : []),
      JSON.stringify({ type: "result", session_id: "claude-session-1", ...resultEvent }),
    ].join("\n"),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
  };
}

function mockExecutionResult(result: ReturnType<typeof buildProcResult>) {
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version")
      ? { ...result, exitCode: 0, stdout: "2.1.284 (Claude Code)" }
      : result,
  );
}

function buildContext() {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Claude Coder",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli" },
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

describe("claude_local failure classification precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps max_turns_exhausted when stdout mentions model_not_found", async () => {
    mockExecutionResult(
      buildProcResult({ is_error: true, subtype: "error_max_turns" }, POISONED_TOOL_OUTPUT),
    );

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("max_turns_exhausted");
  });

  it("still reports model_not_found when the provider returns it", async () => {
    mockExecutionResult(
      buildProcResult({ is_error: true, subtype: "error", result: "API Error: 404 model not found" }),
    );

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("model_not_found");
  });

  it.each([
    "Prompt is too long",
    "API Error: 400 input is too long for requested model",
    "Compacting failed: Conversation too long",
  ])("clears the session and reports context_window_exhausted on %s", async (providerError) => {
    mockExecutionResult(
      buildProcResult({ subtype: "error", is_error: true, result: providerError }),
    );
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("context_window_exhausted");
    expect(result.clearSession).toBe(true);
    expect(result.resultJson).toMatchObject({ stopReason: "context_window_exhausted" });
  });

  it("retries once in a fresh session when a resumed CLI session exhausts context before tool work", async () => {
    let call = 0;
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      if (args.includes("--version")) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)", stderr: "", pid: 1, startedAt: new Date().toISOString() };
      }
      call += 1;
      if (call === 1) {
        return buildProcResult({ subtype: "error", is_error: true, result: "Prompt is too long" });
      }
      return {
        ...buildProcResult({ subtype: "success", is_error: false, session_id: "claude-session-fresh", result: "Recovered in fresh session." }),
        exitCode: 0,
      };
    });

    const ctx = buildContext();
    ctx.runtime.sessionId = "11111111-1111-4111-8111-111111111111" as never;
    const result = await execute(ctx as never);

    expect(call).toBe(2);
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe("claude-session-fresh");
  });

  it("does not replay a resumed CLI session that exhausted context after tool work already ran", async () => {
    let call = 0;
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      if (args.includes("--version")) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)", stderr: "", pid: 1, startedAt: new Date().toISOString() };
      }
      call += 1;
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
          JSON.stringify({ type: "assistant", session_id: "claude-session-1", message: { content: [{ type: "tool_use", id: "tu-1", name: "Figma", input: {} }] } }),
          JSON.stringify({ type: "result", session_id: "claude-session-1", subtype: "error", is_error: true, result: "Prompt is too long" }),
        ].join("\n"),
        stderr: "",
        pid: 321,
        startedAt: new Date().toISOString(),
      };
    });

    const ctx = buildContext();
    ctx.runtime.sessionId = "11111111-1111-4111-8111-111111111111" as never;
    const result = await execute(ctx as never);

    expect(call).toBe(1);
    expect(result.errorCode).toBe("context_window_exhausted");
    expect(result.clearSession).toBe(true);
  });
});
