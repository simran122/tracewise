import { NONE_REPORTED } from "../../../src/server/permissions/denial-reports.js";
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
  new ClaudeSessionRunner(
    { claudeBin: "claude" },
    launcher,
    new FixedClock(),
    silentLogger(),
    {
      PATH: "/bin",
    },
    { publish: () => undefined },
    NONE_REPORTED,
  );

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

  it("streams text being written as drafts and clears a draft the session never finished", async () => {
    const drafts: string[] = [];
    const launcher = new ReplayLauncher(
      [
        JSON.stringify({
          type: "stream_event",
          session_id: "s",
          event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking at" } },
        }),
      ],
      1,
    );
    const subject = new ClaudeSessionRunner(
      { claudeBin: "claude" },
      launcher,
      new FixedClock(),
      silentLogger(),
      { PATH: "/bin" },
      { publish: (draft) => drafts.push(draft.text) },
      NONE_REPORTED,
    );
    await expect(subject.run(spec, context())).rejects.toBeInstanceOf(ClaudeSessionError);
    expect(drafts).toEqual(["Looking at", ""]);
    expect(launcher.launched[0]?.args).toContain("--include-partial-messages");
  });

  it("answers as soon as the result is printed, lets the CLI exit on its own, and resumes only after it has", async () => {
    // The CLI prints its result ~1.4 s before it exits (P4d): that wait must not reach the chat.
    const exit = Promise.withResolvers<number | null>();
    const launched: string[] = [];
    let killed = 0;
    const launcher: ProcessLauncher = {
      launch: (processSpec) => {
        launched.push(processSpec.args.includes("--resume") ? "resume" : "first");
        return {
          lines: (async function* lines() {
            for (const line of RECORDED_SESSION) {
              await Promise.resolve();
              yield line;
            }
          })(),
          exited: launched.length === 1 ? exit.promise : Promise.resolve(0),
          stderrTail: () => "",
          kill: () => {
            killed += 1;
          },
        };
      },
    };
    const subject = runner(launcher);
    const outcome = await subject.run(spec, context());
    expect(killed).toBe(0);

    let resumed = false;
    const resume = subject
      .run(
        new ClaudeCommandBuilder("/repo", "next", "opus").resume(outcome.result.sessionId).value,
        context(),
      )
      .then(() => {
        resumed = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(launched).toEqual(["first"]);
    expect(resumed).toBe(false);
    exit.resolve(0);
    await resume;
    expect(launched).toEqual(["first", "resume"]);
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
