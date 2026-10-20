import { NONE_REPORTED } from "../../../src/server/permissions/denial-reports.js";
import { describe, expect, it, vi } from "vitest";
import { ClaudeLiveSession } from "../../../src/server/claude/live-session.js";
import { ClaudeCommandBuilder } from "../../../src/server/claude/session-spec.js";
import { ClaudeSessionError, SessionLimitExceededError } from "../../../src/server/core/errors.js";
import type {
  InteractiveProcess,
  InteractiveProcessLauncher,
  InteractiveProcessSpec,
} from "../../../src/server/core/process.js";
import { AgentText, type RunEvent } from "../../../src/server/domain/run/run-events.js";
import { FixedClock, silentLogger } from "../../support/fakes.js";

type Message = Record<string, unknown>;

/** A `claude --input-format stream-json` process as the spike recorded it: one result per user line. */
class ScriptedProcess implements InteractiveProcess {
  readonly written: Message[] = [];
  ended = false;
  killed = false;
  private readonly queue: string[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  private readonly exit = Promise.withResolvers<number | null>();
  readonly exited = this.exit.promise;
  readonly lines: AsyncIterable<string> = this.iterate();

  constructor(private readonly reply: (message: Message, process: ScriptedProcess) => void) {}

  write(line: string): void {
    const message = JSON.parse(line) as Message;
    this.written.push(message);
    this.reply(message, this);
  }

  emit(...messages: Message[]): void {
    this.queue.push(...messages.map((m) => JSON.stringify(m)));
    this.wake?.();
  }

  finish(code: number | null): void {
    this.done = true;
    this.wake?.();
    this.exit.resolve(code);
  }

  end(): void {
    this.ended = true;
    this.finish(0);
  }

  kill(): void {
    this.killed = true;
    this.finish(null);
  }

  stderrTail(): string {
    return "";
  }

  private async *iterate(): AsyncGenerator<string> {
    for (;;) {
      while (this.queue.length > 0) yield this.queue.shift() ?? "";
      if (this.done) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

const turn = (text: string, subtype = "success"): Message[] => [
  { type: "system", subtype: "init", session_id: "s1", model: "opus", cwd: "/w", mcp_servers: [] },
  { type: "assistant", session_id: "s1", message: { content: [{ type: "text", text }] } },
  {
    type: "result",
    subtype,
    session_id: "s1",
    is_error: subtype !== "success",
    num_turns: 1,
    duration_ms: 5,
    result: text,
  },
];

/** Echoes each message; "slow" waits for an interrupt; "crash" exits without a result. */
const echo = (message: Message, process: ScriptedProcess): void => {
  if (message["type"] === "control_request") {
    process.emit(
      { type: "control_response", response: { subtype: "success" } },
      ...turn("", "error_during_execution").slice(2),
    );
    return;
  }
  const content = String((message["message"] as { content: unknown }).content);
  if (content === "slow") return;
  if (content === "crash") {
    process.finish(1);
    return;
  }
  process.emit(...turn(`echo: ${content}`));
};

/** Calls tool after tool until it's interrupted: an answer that would go on and on. */
const busy = (message: Message, process: ScriptedProcess): void => {
  if (message["type"] === "control_request") {
    process.emit({
      type: "result",
      subtype: "error_during_execution",
      session_id: "s1",
      is_error: true,
      num_turns: 3,
      duration_ms: 5,
    });
    return;
  }
  process.emit(
    { type: "system", subtype: "init", session_id: "s1", model: "opus", cwd: "/w", mcp_servers: [] },
    ...[1, 2, 3].map((n) => ({
      type: "assistant",
      session_id: "s1",
      message: {
        content: [{ type: "tool_use", id: `t${String(n)}`, name: "Read", input: { file_path: "/w/a" } }],
      },
    })),
  );
};

/** A stuck claude: it never answers, not even an interrupt. */
const deaf = (): void => undefined;

const setup = (reply: (message: Message, process: ScriptedProcess) => void = echo) => {
  const launched: InteractiveProcessSpec[] = [];
  let process: ScriptedProcess | null = null;
  const launcher: InteractiveProcessLauncher = {
    launchInteractive: (spec) => {
      launched.push(spec);
      process = new ScriptedProcess(reply);
      return process;
    },
  };
  const events: RunEvent[] = [];
  const session = new ClaudeLiveSession(
    new ClaudeCommandBuilder("/repo", "(sent per message)", "opus").resume("s1").value,
    {
      claudeBin: "claude",
      baseEnv: { PATH: "/bin" },
      launcher,
      clock: new FixedClock(),
      logger: silentLogger(),
      drafts: { publish: () => undefined },
      denials: NONE_REPORTED,
    },
    { runId: "run-1", source: { phase: "triage" }, onEvent: (event) => events.push(event) },
  );
  const current = (): ScriptedProcess => {
    if (!process) throw new Error("no process");
    return process;
  };
  return { session, launched, events, current };
};

describe("ClaudeLiveSession", () => {
  it("answers several messages from one process, each with its own result", async () => {
    const { session, launched, events } = setup();
    expect((await session.send("hello")).text).toBe("echo: hello");
    expect((await session.send("hi")).text).toBe("echo: hi");
    expect(launched).toHaveLength(1);
    expect(events.filter((e) => e instanceof AgentText).map((e) => e.text)).toEqual([
      "echo: hello",
      "echo: hi",
    ]);
  });

  it("starts claude with stream-json input and the run's isolation flags, resuming the Lead's session", () => {
    const { launched } = setup();
    const args = launched[0]?.args ?? [];
    expect(args).toEqual(
      expect.arrayContaining(["--input-format", "stream-json", "--strict-mcp-config", "--resume", "s1"]),
    );
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("project");
  });

  it("stops an answer with an interrupt; the session lives on for the next message", async () => {
    const { session, current } = setup();
    const stop = new AbortController();
    const answer = session.send("slow", stop.signal);
    stop.abort();
    const result = await answer;
    expect(result.isError).toBe(true);
    expect(current().written.at(-1)).toMatchObject({
      type: "control_request",
      request: { subtype: "interrupt" },
    });
    expect(session.alive).toBe(true);
    expect((await session.send("next")).text).toBe("echo: next");
  });

  it("stops claude when it ignores an interrupt, so the answer (and the messages after it) can't hang", async () => {
    vi.useFakeTimers();
    try {
      const { session, current } = setup(deaf);
      const stop = new AbortController();
      const failed = expect(session.send("hello", stop.signal)).rejects.toBeInstanceOf(ClaudeSessionError);
      stop.abort();
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      expect(current().killed).toBe(true);
      expect(session.alive).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends an answer stopped at its tool-call limit as a limit, not as an answer, and stays open", async () => {
    const { session } = setup(busy);
    const answer = session.send("go", undefined, { maxToolCalls: 2, timeoutMs: 60_000 });
    await expect(answer).rejects.toBeInstanceOf(SessionLimitExceededError);
    await expect(answer).rejects.toMatchObject({ limit: "turns" });
    expect(session.alive).toBe(true);
  });

  it("fails the answer when claude exits mid-answer, and is no longer alive", async () => {
    const { session } = setup();
    await expect(session.send("crash")).rejects.toBeInstanceOf(ClaudeSessionError);
    expect(session.alive).toBe(false);
    await expect(session.send("again")).rejects.toBeInstanceOf(ClaudeSessionError);
  });

  it("closes by ending its input, letting claude exit on its own", async () => {
    const { session, current } = setup();
    await session.send("hello");
    session.close();
    expect(current().ended).toBe(true);
    expect(current().killed).toBe(false);
  });
});
