import type {
  SessionContext,
  SessionOutcome,
  SessionRunner,
} from "../../src/server/claude/session-runner.js";
import type { SessionSpec } from "../../src/server/claude/session-spec.js";
import { JsonLogger, type Logger } from "../../src/server/core/logger.js";
import type { ProcessLauncher, ProcessSpec, RunningProcess } from "../../src/server/core/process.js";
import type { Clock, IdGenerator } from "../../src/server/core/system.js";
import { SessionStarted } from "../../src/server/domain/run/run-events.js";

export class FixedClock implements Clock {
  constructor(private current = new Date("2026-10-16T10:00:00.000Z")) {}

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export class SequentialIds implements IdGenerator {
  private counter = 0;

  next(): string {
    this.counter += 1;
    return `id-${this.counter}`;
  }
}

export const silentLogger = (): Logger => new JsonLogger({ write: () => undefined }, "error");

export const memoryLogger = (): { logger: Logger; lines: string[] } => {
  const lines: string[] = [];
  return { logger: new JsonLogger({ write: (line) => lines.push(line) }, "debug"), lines };
};

export interface ScriptedTurn {
  readonly structuredOutput: unknown;
  readonly sessionId?: string;
  /** The session starts (its id is announced) and works until it's stopped: then it fails with the stop's reason. */
  readonly hang?: true;
}

/** SessionRunner fake: answers each call through `script`, records every spec it was given. */
export class ScriptedSessionRunner implements SessionRunner {
  readonly calls: { spec: SessionSpec; context: SessionContext }[] = [];

  constructor(private readonly script: (spec: SessionSpec, callIndex: number) => ScriptedTurn | Error) {}

  run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    const index = this.calls.length;
    this.calls.push({ spec, context });
    const turn = this.script(spec, index);
    if (turn instanceof Error) return Promise.reject(turn);
    const sessionId = turn.sessionId ?? `session-${index + 1}`;
    if (turn.hang) {
      context.onEvent(
        new SessionStarted(context.runId, new Date(), context.source, sessionId, spec.model, spec.cwd),
      );
      return new Promise((_resolve, reject) => {
        const stop = (): void => {
          reject(context.signal.reason instanceof Error ? context.signal.reason : new Error("stopped"));
        };
        if (context.signal.aborted) stop();
        else context.signal.addEventListener("abort", stop, { once: true });
      });
    }
    return Promise.resolve({
      init: { sessionId, model: spec.model, cwd: spec.cwd, mcpServers: [] },
      result: {
        sessionId,
        isError: false,
        subtype: "success",
        numTurns: 3,
        durationMs: 1000,
        text: "",
        structuredOutput: turn.structuredOutput,
        permissionDenials: 0,
        terminalReason: "completed",
      },
    });
  }
}

/** ProcessLauncher fake that replays recorded stdout lines. */
export class ReplayLauncher implements ProcessLauncher {
  readonly launched: ProcessSpec[] = [];
  killed = 0;

  constructor(
    private readonly lines: readonly string[],
    private readonly exitCode: number | null = 0,
    private readonly stderr = "",
  ) {}

  launch(spec: ProcessSpec): RunningProcess {
    this.launched.push(spec);
    const lines = this.lines;
    return {
      lines: (async function* replay() {
        for (const line of lines) {
          await Promise.resolve();
          yield line;
        }
      })(),
      exited: Promise.resolve(this.exitCode),
      stderrTail: () => this.stderr,
      kill: () => {
        this.killed += 1;
      },
    };
  }
}

/** No saved SSH keys (Settings → SSH keys), for data-source tests that don't use them. */
export const NO_SSH_KEYS = {
  exists: (): boolean => false,
  secretsFor: (): Promise<null> => Promise.resolve(null),
};

/** No API addresses confirmed in chat yet. */
export const NO_API_ADDRESSES = { addressOf: (): null => null };

/** A permission gate's denial reports, dropped (tests that don't look at the chat). */
export const NO_DENIAL_REPORTS = { report: (): void => undefined };
