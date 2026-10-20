import { readFileSync } from "node:fs";
import type {
  InteractiveProcess,
  InteractiveProcessLauncher,
  InteractiveProcessSpec,
  ProcessLauncher,
  ProcessSpec,
  RunningProcess,
} from "../../src/server/core/process.js";

export interface PromptDecision {
  readonly behavior: "allow" | "deny";
  readonly message?: string;
}

/** What the real `dbg-data` bridge does: forward a data tool call with the session's token. */
export type DataBridge = (
  token: string,
  name: string,
  args: Record<string, unknown>,
) => Promise<{ readonly text: string; readonly isError: boolean }>;

export interface LeadBridge {
  ask(token: string, question: string): Promise<string>;
  messages(token: string): Promise<string[]>;
  /** The Lead's `rca_propose_revision`. */
  proposeRca?(token: string, revision: Record<string, unknown>): Promise<string>;
}

export type AskPermission = (
  token: string,
  toolName: string,
  input: Record<string, unknown>,
) => Promise<PromptDecision>;

export interface FakeSession {
  readonly spec: ProcessSpec;
  readonly agent: string | null;
  readonly resume: string | null;
  readonly sessionId: string;
  /** What the real approval bridge does: present this session's token to the server. */
  ask(toolName: string, input: Record<string, unknown>): Promise<PromptDecision>;
  /** Bridge tools `ask_lead` and `check_lead_messages`. */
  askLead(question: string): Promise<string>;
  checkMessages(): Promise<string[]>;
  /** Bridge tool `rca_propose_revision` (the Lead answering you). */
  proposeRca(revision: Record<string, unknown>): Promise<string>;
  /** A `dbg-data` tool call (data sources, memory). */
  callData(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly text: string; readonly isError: boolean }>;
  readonly prompt: string;
  /** Resolves when the process is killed: a behaviour that awaits it "thinks" until it's stopped. */
  untilKilled(): Promise<void>;
  /** The `claude` process dies mid-answer (no result). */
  crash(): void;
}

export type FakeBehaviour = (session: FakeSession) => AsyncGenerator<Record<string, unknown>>;

const valueAfter = (args: readonly string[], flag: string): string | null => {
  const index = args.indexOf(flag);
  return index === -1 ? null : (args[index + 1] ?? null);
};

/** The session token the app gave this process (its MCP bridge config). */
export const tokenFrom = (spec: Pick<ProcessSpec, "args">): string | null => {
  const path = valueAfter(spec.args, "--mcp-config");
  if (!path) return null;
  const config = JSON.parse(readFileSync(path, "utf8")) as {
    mcpServers: Record<string, { env: Record<string, string> }>;
  };
  return Object.values(config.mcpServers)[0]?.env["DBG_SESSION_TOKEN"] ?? null;
};

/** A stand-in for the `claude` binary: scripted stream-json output plus real permission round-trips. */
/** What `claude auth status` prints when signed in with a claude.ai subscription (spike: P4d). */
export const SIGNED_IN = {
  loggedIn: true,
  authMethod: "claude.ai",
  email: "you@example.com",
  subscriptionType: "max",
};

export class FakeClaudeLauncher implements ProcessLauncher, InteractiveProcessLauncher {
  /** Sessions only; `claude auth status` checks are answered from {@link authStatus} and not recorded. */
  readonly launched: ProcessSpec[] = [];
  /** Live sessions (`--input-format stream-json`), and every message written to them, in order. */
  readonly interactive: InteractiveProcessSpec[] = [];
  readonly interactiveMessages: string[] = [];
  /** How many live sessions were closed (their input ended). */
  readonly interactiveEnded = { count: 0 };
  /** `claude auth status` output; tests sign the fake CLI out by replacing it. */
  authStatus: Record<string, unknown> = SIGNED_IN;
  /** Small in-app tasks (`--tools ""`, P4d), answered with {@link quickAnswer} and kept apart from sessions. */
  readonly quickTasks: ProcessSpec[] = [];
  quickAnswer: Record<string, unknown> = { title: "Cart total crashes on a null price" };
  private askPermission: AskPermission | null = null;
  private leadBridge: LeadBridge | null = null;
  private dataBridge: DataBridge | null = null;
  private counter = 0;

  constructor(private readonly behaviour: FakeBehaviour) {}

  attach(ask: AskPermission, lead?: LeadBridge, data?: DataBridge): void {
    this.dataBridge = data ?? null;
    this.askPermission = ask;
    this.leadBridge = lead ?? null;
  }

  launch(spec: ProcessSpec): RunningProcess {
    if (spec.args[0] === "auth") return this.authStatusProcess();
    if (valueAfter(spec.args, "--tools") === "") return this.quickTaskProcess(spec);
    this.launched.push(spec);
    this.counter += 1;
    const resume = valueAfter(spec.args, "--resume");
    const killed = Promise.withResolvers<undefined>();
    const session = this.session(
      spec,
      resume ?? `session-${String(this.counter)}`,
      resume,
      () => killed.promise,
      () => {
        state.killed = true;
        killed.resolve(undefined);
      },
    );
    const state = { killed: false };
    let resolveExit: (code: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((resolve) => {
      resolveExit = resolve;
    });
    const generator = this.behaviour(session);
    const lines = (async function* stream() {
      try {
        for await (const message of generator) {
          if (state.killed) break;
          yield JSON.stringify(message);
        }
      } finally {
        resolveExit(state.killed ? null : 0);
      }
    })();
    return {
      lines,
      exited,
      stderrTail: () => "",
      kill: () => {
        state.killed = true;
        killed.resolve(undefined);
      },
    };
  }

  /**
   * A live session (`--input-format stream-json`): every user line written to it runs the behaviour as one turn of the
   * same session; an interrupt ends the current turn with `error_during_execution`, as the real CLI does (spike, P4d).
   */
  launchInteractive(spec: InteractiveProcessSpec): InteractiveProcess {
    this.interactive.push(spec);
    this.counter += 1;
    const resume = valueAfter(spec.args, "--resume");
    const sessionId = resume ?? `session-${String(this.counter)}`;
    const behaviour = this.behaviour;
    const makeSession = (text: string, untilKilled: () => Promise<undefined>): FakeSession =>
      this.session({ ...spec, stdin: text }, sessionId, resume, untilKilled, () => {
        state.killed = true;
        wake?.();
      });
    const messages = this.interactiveMessages;
    const inputs: Record<string, unknown>[] = [];
    const state = { ended: false, killed: false };
    let wake: (() => void) | null = null;
    let interruptTurn: (() => void) | null = null;
    const exit = Promise.withResolvers<number | null>();
    const nextInput = async (): Promise<Record<string, unknown> | null> => {
      for (;;) {
        const input = inputs.shift();
        if (input) return input;
        if (state.ended || state.killed) return null;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    };
    const ended = this.interactiveEnded;
    const lines = (async function* turns() {
      try {
        for (;;) {
          const input = await nextInput();
          if (!input) return;
          const content = (input["message"] as { content?: unknown } | undefined)?.content;
          const text = typeof content === "string" ? content : "";
          messages.push(text);
          const interrupted = Promise.withResolvers<undefined>();
          const turn = { interrupted: false, result: false };
          interruptTurn = () => {
            turn.interrupted = true;
            interrupted.resolve(undefined);
          };
          for await (const message of behaviour(makeSession(text, () => interrupted.promise))) {
            if (state.killed) return;
            if (message["type"] === "result") turn.result = true;
            yield JSON.stringify(message);
            if (turn.interrupted) break;
          }
          if (turn.interrupted && !turn.result) {
            yield JSON.stringify({
              type: "result",
              subtype: "error_during_execution",
              session_id: sessionId,
              is_error: true,
              num_turns: 1,
              duration_ms: 1,
            });
          }
          interruptTurn = null;
        }
      } finally {
        exit.resolve(state.killed ? null : 0);
      }
    })();
    return {
      lines,
      exited: exit.promise,
      write: (line) => {
        const input = JSON.parse(line) as Record<string, unknown>;
        if (input["type"] === "control_request") interruptTurn?.();
        else inputs.push(input);
        wake?.();
      },
      end: () => {
        state.ended = true;
        ended.count += 1;
        wake?.();
      },
      kill: () => {
        state.killed = true;
        interruptTurn?.();
        wake?.();
      },
      stderrTail: () => "",
    };
  }

  private session(
    spec: ProcessSpec,
    sessionId: string,
    resume: string | null,
    untilKilled: () => Promise<undefined>,
    crash: () => void,
  ): FakeSession {
    return {
      untilKilled,
      crash,
      spec,
      agent: valueAfter(spec.args, "--agent"),
      resume,
      sessionId,
      prompt: spec.stdin,
      askLead: (question) => {
        const token = tokenFrom(spec);
        return this.leadBridge && token ? this.leadBridge.ask(token, question) : Promise.resolve("no bridge");
      },
      callData: (name, args) => {
        const token = tokenFrom(spec);
        return this.dataBridge && token
          ? this.dataBridge(token, name, args)
          : Promise.resolve({ text: "no data bridge", isError: true });
      },
      proposeRca: (revision) => {
        const token = tokenFrom(spec);
        return this.leadBridge?.proposeRca && token
          ? this.leadBridge.proposeRca(token, revision)
          : Promise.resolve("no bridge");
      },
      checkMessages: () => {
        const token = tokenFrom(spec);
        return this.leadBridge && token ? this.leadBridge.messages(token) : Promise.resolve([]);
      },
      ask: (toolName, input) => {
        const token = tokenFrom(spec);
        if (!this.askPermission || !token) return Promise.resolve({ behavior: "deny", message: "no bridge" });
        return this.askPermission(token, toolName, input);
      },
    };
  }

  private quickTaskProcess(spec: ProcessSpec): RunningProcess {
    this.quickTasks.push(spec);
    const answer = this.quickAnswer;
    return {
      lines: (async function* answerOnce() {
        await Promise.resolve();
        yield JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "quick",
          is_error: false,
          num_turns: 2,
          duration_ms: 10,
          result: JSON.stringify(answer),
          structured_output: answer,
        });
      })(),
      exited: Promise.resolve(0),
      stderrTail: () => "",
      kill: () => undefined,
    };
  }

  private authStatusProcess(): RunningProcess {
    const output = JSON.stringify(this.authStatus, null, 2).split("\n");
    return {
      lines: (async function* print() {
        for (const line of output) {
          await Promise.resolve();
          yield line;
        }
      })(),
      exited: Promise.resolve(this.authStatus["loggedIn"] === true ? 0 : 1),
      stderrTail: () => "",
      kill: () => undefined,
    };
  }
}

export const init = (session: FakeSession): Record<string, unknown> => ({
  type: "system",
  subtype: "init",
  session_id: session.sessionId,
  model: "claude-opus-5-5",
  cwd: session.spec.cwd,
  mcp_servers: [{ name: "dbg-approve", status: "connected" }],
});

export const toolUse = (
  id: string,
  name: string,
  input: Record<string, unknown>,
): Record<string, unknown> => ({
  type: "assistant",
  session_id: "s",
  message: { content: [{ type: "tool_use", id, name, input }] },
});

export const toolResult = (id: string, text: string, isError = false): Record<string, unknown> => ({
  type: "user",
  session_id: "s",
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] },
});

export const result = (session: FakeSession, structuredOutput: unknown): Record<string, unknown> => ({
  type: "result",
  subtype: "success",
  session_id: session.sessionId,
  is_error: false,
  num_turns: 3,
  duration_ms: 1200,
  structured_output: structuredOutput,
  permission_denials: [],
});
