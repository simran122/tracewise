import type { AppConfig, SessionLimits } from "../core/config.js";
import {
  ClaudeSessionError,
  ClaudeUnavailableError,
  DomainError,
  RunStoppedError,
  errorMessage,
} from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { ProcessLauncher } from "../core/process.js";
import type { Clock } from "../core/system.js";
import type { EventSource, RunEvent } from "../domain/run/run-events.js";
import { ClaudeCommandBuilder, type SessionSpec } from "./session-spec.js";
import { type SessionInit, type SessionResult, StreamJsonAdapter } from "./stream-json-adapter.js";

export interface SessionContext {
  readonly runId: string;
  readonly source: EventSource;
  readonly limits: SessionLimits;
  readonly signal: AbortSignal;
  readonly onEvent: (event: RunEvent) => void;
}

export interface SessionOutcome {
  readonly init: SessionInit | null;
  readonly result: SessionResult;
}

/** Runs one headless Claude Code session to completion. Decorators wrap this interface. */
export interface SessionRunner {
  run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome>;
}

/** Reads `aborted` through a call so TypeScript does not keep a stale narrowing across awaits. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted;

const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof DomainError ? signal.reason : new RunStoppedError("Run was stopped");

export class ClaudeSessionRunner implements SessionRunner {
  constructor(
    private readonly config: Pick<AppConfig, "claudeBin">,
    private readonly launcher: ProcessLauncher,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly baseEnv: Readonly<Record<string, string | undefined>>,
  ) {}

  async run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    if (isAborted(context.signal)) throw abortReason(context.signal);
    const processSpec = ClaudeCommandBuilder.from(spec).build(this.config.claudeBin, this.baseEnv);
    const child = this.launcher.launch(processSpec);
    const adapter = new StreamJsonAdapter({ runId: context.runId, source: context.source }, this.clock);
    const onAbort = (): void => {
      child.kill();
    };
    context.signal.addEventListener("abort", onAbort, { once: true });

    let init: SessionInit | null = null;
    let result: SessionResult | null = null;
    let accountError: string | null = null;
    try {
      for await (const line of child.lines) {
        const raw = this.parseLine(line);
        if (raw === undefined) continue;
        const adapted = adapter.adapt(raw);
        init = adapted.init ?? init;
        result = adapted.result ?? result;
        accountError = adapted.accountError ?? accountError;
        for (const event of adapted.events) context.onEvent(event);
      }
      const exitCode = await child.exited;
      if (isAborted(context.signal)) throw abortReason(context.signal);
      if (accountError) throw new ClaudeUnavailableError(`Claude Code: ${accountError}`);
      if (!result) {
        throw new ClaudeSessionError(
          `Claude Code exited (code ${String(exitCode)}) without a result`,
          child.stderrTail(),
        );
      }
      return { init, result };
    } catch (error: unknown) {
      if (isAborted(context.signal)) throw abortReason(context.signal);
      if (error instanceof DomainError) throw error;
      throw new ClaudeSessionError(`Claude Code session failed: ${errorMessage(error)}`, child.stderrTail(), {
        cause: error,
      });
    } finally {
      context.signal.removeEventListener("abort", onAbort);
      child.kill();
    }
  }

  private parseLine(line: string): unknown {
    if (!line.trim()) return undefined;
    try {
      return JSON.parse(line) as unknown;
    } catch {
      this.logger.warn("Ignoring non-JSON line from Claude Code", { preview: line.slice(0, 120) });
      return undefined;
    }
  }
}
