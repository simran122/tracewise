import { describe, expect, it } from "vitest";
import {
  TimeoutSessionRunner,
  ToolCallLimitSessionRunner,
} from "../../../src/server/claude/session-runner-decorators.js";
import { ClaudeSessionRunner, type SessionContext } from "../../../src/server/claude/session-runner.js";
import { ClaudeCommandBuilder } from "../../../src/server/claude/session-spec.js";
import {
  ClaudeSessionError,
  ClaudeUnavailableError,
  RunStoppedError,
  SessionLimitExceededError,
} from "../../../src/server/core/errors.js";
import type { ProcessLauncher, RunningProcess } from "../../../src/server/core/process.js";
import type { RunEvent } from "../../../src/server/domain/run/run-events.js";
import { FixedClock, ReplayLauncher, silentLogger } from "../../support/fakes.js";
import { RECORDED_SESSION } from "../../support/recorded-session.js";

const spec = new ClaudeCommandBuilder("/repo", "investigate", "opus").value;

const context = (overrides: Partial<SessionContext> = {}): SessionContext & { events: RunEvent[] } => {
  const events: RunEvent[] = [];
  return {
    runId: "run-1",
    source: { phase: "triage" },
    limits: { maxToolCalls: 10, timeoutMs: 60_000 },
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    events,
    ...overrides,
  };
};

const runner = (launcher: ProcessLauncher): ClaudeSessionRunner =>
  new ClaudeSessionRunner({ claudeBin: "claude" }, launcher, new FixedClock(), silentLogger(), {
    PATH: "/bin",
  });

/** A process whose output never ends until killed. */
class HangingLauncher implements ProcessLauncher {
  killed = false;

  launch(): RunningProcess {
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      lines: (async function* hang() {
        await done;
        yield* [];
      })(),
      exited: done.then(() => null),
      stderrTail: () => "",
      kill: () => {
        this.killed = true;
        release();
      },
    };
  }
}

describe("ClaudeSessionRunner", () => {
  it("streams events and returns the session result", async () => {
    const launcher = new ReplayLauncher([...RECORDED_SESSION, "not json", ""]);
    const ctx = context();
    const outcome = await runner(launcher).run(spec, ctx);

    expect(outcome.result).toMatchObject({
      sessionId: "98f300b5",
      numTurns: 2,
      structuredOutput: { answer: "subtracts" },
    });
    expect(outcome.init?.cwd).toBe("/repo");
    expect(ctx.events).toHaveLength(6);
    expect(launcher.launched[0]?.stdin).toBe("investigate");
  });

  it("fails with stderr diagnostics when Claude Code exits without a result", async () => {
    const launcher = new ReplayLauncher([RECORDED_SESSION[0] ?? ""], 1, "Error: not logged in");
    const error = await runner(launcher)
      .run(spec, context())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeSessionError);
    expect((error as ClaudeSessionError).stderrTail).toContain("not logged in");
  });

  it("reports a signed-out CLI as Claude being unavailable, with the CLI's own words", async () => {
    // Recorded from claude 2.1.302 with no login (P4d): a synthetic assistant message, then an error result.
    const launcher = new ReplayLauncher(
      [
        RECORDED_SESSION[0] ?? "",
        JSON.stringify({
          type: "assistant",
          session_id: "s",
          error: "authentication_failed",
          is_api_error_message: true,
          message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "s",
          is_error: true,
          num_turns: 1,
          duration_ms: 58,
          result: "Not logged in · Please run /login",
          terminal_reason: "api_error",
        }),
      ],
      1,
    );
    const error = await runner(launcher)
      .run(spec, context())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeUnavailableError);
    expect((error as Error).message).toBe("Claude Code: Not logged in · Please run /login");
  });

  it("kills the process and reports a stop when the run is aborted", async () => {
    const launcher = new HangingLauncher();
    const controller = new AbortController();
    const pending = runner(launcher).run(spec, context({ signal: controller.signal }));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(RunStoppedError);
    expect(launcher.killed).toBe(true);
  });
});

describe("session runner decorators", () => {
  it("TimeoutSessionRunner aborts with a timeout limit error", async () => {
    const launcher = new HangingLauncher();
    const subject = new TimeoutSessionRunner(runner(launcher));
    const error = await subject
      .run(spec, context({ limits: { maxToolCalls: 10, timeoutMs: 20 } }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionLimitExceededError);
    expect((error as SessionLimitExceededError).limit).toBe("timeout");
    expect(launcher.killed).toBe(true);
  });

  it("ToolCallLimitSessionRunner aborts once tool calls exceed the limit", async () => {
    const toolCall = RECORDED_SESSION[1] ?? "";
    const launcher = new ReplayLauncher([RECORDED_SESSION[0] ?? "", toolCall, toolCall, toolCall]);
    const subject = new ToolCallLimitSessionRunner(runner(launcher));
    const error = await subject
      .run(spec, context({ limits: { maxToolCalls: 2, timeoutMs: 60_000 } }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionLimitExceededError);
    expect((error as SessionLimitExceededError).limit).toBe("turns");
  });
});
