import type { AppConfig, SessionLimits } from "../core/config.js";
import {
  ClaudeSessionError,
  ClaudeUnavailableError,
  DomainError,
  RunStoppedError,
  errorMessage,
} from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { ProcessLauncher, RunningProcess } from "../core/process.js";
import type { Clock } from "../core/system.js";
import type { EventSource, RunEvent } from "../domain/run/run-events.js";
import type { LiveDrafts } from "../application/live-drafts.js";
import type { ReportedDenials } from "../permissions/denial-reports.js";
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

/** How long a process that already printed its result may take to exit before it's stopped. */
const EXIT_GRACE_MS = 15_000;

export class ClaudeSessionRunner implements SessionRunner {
  /** Session id → its last process finishing in the background. */
  private readonly exiting = new Map<string, Promise<void>>();

  constructor(
    private readonly config: Pick<AppConfig, "claudeBin">,
    private readonly launcher: ProcessLauncher,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly baseEnv: Readonly<Record<string, string | undefined>>,
    /** Where text still being written goes, live (never stored). */
    private readonly drafts: Pick<LiveDrafts, "publish">,
    /** Denials already shown by the permission gate, left out at the session's end. */
    private readonly denials: ReportedDenials,
  ) {}

  async run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    if (isAborted(context.signal)) throw abortReason(context.signal);
    // A resumed session waits until the process that last used it has exited, so its history is complete.
    if (spec.resumeSessionId) await this.exiting.get(spec.resumeSessionId);
    const processSpec = ClaudeCommandBuilder.from(spec).build(this.config.claudeBin, this.baseEnv);
    const child = this.launcher.launch(processSpec);
    const adapter = new StreamJsonAdapter(
      { runId: context.runId, source: context.source },
      this.clock,
      this.denials,
    );
    const onAbort = (): void => {
      child.kill();
    };
    context.signal.addEventListener("abort", onAbort, { once: true });

    /** Filled in by the reader as lines arrive. */
    const seen: {
      init: SessionInit | null;
      result: SessionResult | null;
      accountError: string | null;
      drafting: boolean;
    } = { init: null, result: null, accountError: null, drafting: false };
    const draft = (text: string): void => {
      seen.drafting = text !== "";
      const { phase, repoId } = context.source;
      this.drafts.publish({ runId: context.runId, phase, ...(repoId ? { repoId } : {}), text });
    };
    const resultSeen = Promise.withResolvers<undefined>();
    // Reads every line until the process closes its output, even after we've answered with the result.
    const reading = (async () => {
      for await (const line of child.lines) {
        const raw = this.parseLine(line);
        if (raw === undefined) continue;
        const adapted = adapter.adapt(raw);
        seen.init = adapted.init ?? seen.init;
        seen.result = adapted.result ?? seen.result;
        seen.accountError = adapted.accountError ?? seen.accountError;
        if (adapted.draft !== undefined) draft(adapted.draft);
        for (const event of adapted.events) context.onEvent(event);
        if (adapted.result) resultSeen.resolve(undefined);
      }
    })();
    try {
      // The CLI prints its result ~1.4 s before the process exits: answer as soon as it's printed.
      await Promise.race([reading, resultSeen.promise]);
      if (isAborted(context.signal)) throw abortReason(context.signal);
      if (seen.accountError) throw new ClaudeUnavailableError(`Claude Code: ${seen.accountError}`);
      const { init, result } = seen;
      if (!result) {
        const exitCode = await child.exited;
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
      // A session that ends mid-sentence (stopped, crashed) leaves no half message on screen.
      if (seen.drafting) draft("");
      context.signal.removeEventListener("abort", onAbort);
      if (seen.result && !isAborted(context.signal)) this.letExit(seen.result.sessionId, child, reading);
      else child.kill();
    }
  }

  /** The process already answered: it finishes shutting down in the background, or is stopped after a grace period. */
  private letExit(sessionId: string, child: RunningProcess, reading: Promise<void>): void {
    const timer = setTimeout(() => {
      child.kill();
    }, EXIT_GRACE_MS);
    timer.unref();
    const exited: Promise<void> = Promise.allSettled([reading, child.exited]).then(() => {
      clearTimeout(timer);
      if (this.exiting.get(sessionId) === exited) this.exiting.delete(sessionId);
    });
    this.exiting.set(sessionId, exited);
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
