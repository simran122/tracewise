import type { LiveDrafts } from "../application/live-drafts.js";
import type { SessionLimits } from "../core/config.js";
import {
  ClaudeSessionError,
  ClaudeUnavailableError,
  SessionLimitExceededError,
  errorMessage,
} from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { InteractiveProcess, InteractiveProcessLauncher } from "../core/process.js";
import type { Clock } from "../core/system.js";
import type { ReportedDenials } from "../permissions/denial-reports.js";
import { type EventSource, type RunEvent, ToolCallRequested } from "../domain/run/run-events.js";
import { ClaudeCommandBuilder, type SessionSpec } from "./session-spec.js";
import { type SessionResult, StreamJsonAdapter } from "./stream-json-adapter.js";

export interface LiveSessionDeps {
  readonly claudeBin: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly launcher: InteractiveProcessLauncher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly drafts: Pick<LiveDrafts, "publish">;
  /** Denials already shown by the permission gate, left out at the end of an answer. */
  readonly denials: ReportedDenials;
}

export interface LiveSessionContext {
  readonly runId: string;
  readonly source: EventSource;
  readonly onEvent: (event: RunEvent) => void;
}

/** How long a closed session may take to exit on its own before it's stopped. */
const CLOSE_GRACE_MS = 15_000;
/** How long an interrupted answer may take to end before `claude` is stopped. */
const INTERRUPT_GRACE_MS = 10_000;

/**
 * One Claude Code session kept open for several messages (`--input-format stream-json`), like Claude Code itself:
 * each message goes into a warm process instead of starting `claude` and reloading the session again (spike, P4d:
 * the first token of a warm turn came after 0.99 s). One answer at a time — callers queue their messages.
 */
export class ClaudeLiveSession {
  private readonly process: InteractiveProcess;
  private readonly adapter: StreamJsonAdapter;
  private readonly log: Logger;
  private pending: PromiseWithResolvers<SessionResult> | null = null;
  private accountError: string | null = null;
  private drafting = false;
  private exited = false;
  private interrupts = 0;
  /** The current answer's tool calls and limits, and the limit that stopped it (if one did). */
  private toolCalls = 0;
  private limits: SessionLimits | null = null;
  private exceeded: SessionLimitExceededError["limit"] | null = null;

  constructor(
    spec: SessionSpec,
    private readonly deps: LiveSessionDeps,
    private readonly context: LiveSessionContext,
  ) {
    this.process = deps.launcher.launchInteractive(
      ClaudeCommandBuilder.from(spec).buildInteractive(deps.claudeBin, deps.baseEnv),
    );
    this.adapter = new StreamJsonAdapter(
      { runId: context.runId, source: context.source },
      deps.clock,
      deps.denials,
    );
    this.log = deps.logger.child({ runId: context.runId, phase: context.source.phase, agent: spec.agent });
    this.log.info("Live session starting", {
      cwd: spec.cwd,
      model: spec.model,
      resume: spec.resumeSessionId !== null,
    });
    void this.read();
  }

  /** False once the process has exited (closed, crashed or killed): start a new one. */
  get alive(): boolean {
    return !this.exited;
  }

  /**
   * One message, answered by this session. Resolves with the turn's result (an interrupted turn resolves with
   * `isError`); rejects if `claude` exits mid-answer. `signal` stops the answer with an interrupt; `limits` stop it
   * when it runs too long or calls too many tools.
   */
  send(text: string, signal?: AbortSignal, limits?: SessionLimits): Promise<SessionResult> {
    if (this.exited)
      return Promise.reject(new ClaudeSessionError("The session has ended", this.process.stderrTail()));
    if (this.pending) return Promise.reject(new Error("One message at a time: queue the next one"));
    const turn = Promise.withResolvers<SessionResult>();
    this.pending = turn;
    this.accountError = null;
    this.toolCalls = 0;
    this.limits = limits ?? null;
    this.exceeded = null;
    const onAbort = (): void => {
      this.interrupt();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = limits
      ? setTimeout(() => {
          this.stopAt("timeout");
        }, limits.timeoutMs)
      : null;
    const startedAt = Date.now();
    this.process.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
    return turn.promise.finally(() => {
      signal?.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      this.log.info("Live session turn finished", { elapsedMs: Date.now() - startedAt });
    });
  }

  /**
   * Stops the answer being written (the CLI's interrupt request); the session stays open for the next message.
   * A `claude` that doesn't end the answer within a grace period is stopped, so the answer can't hang.
   */
  interrupt(): void {
    const turn = this.pending;
    if (!turn || this.exited) return;
    this.interrupts += 1;
    this.process.write(
      JSON.stringify({
        type: "control_request",
        request_id: `interrupt-${String(this.interrupts)}`,
        request: { subtype: "interrupt" },
      }),
    );
    setTimeout(() => {
      if (this.pending !== turn) return;
      this.log.warn("Live session ignored an interrupt; stopping it");
      this.process.kill();
    }, INTERRUPT_GRACE_MS).unref();
  }

  /** Ends the session: its input closes and `claude` exits on its own (or is stopped after a grace period). */
  close(): void {
    if (this.exited) return;
    this.process.end();
    setTimeout(() => {
      this.process.kill();
    }, CLOSE_GRACE_MS).unref();
  }

  private async read(): Promise<void> {
    try {
      for await (const line of this.process.lines) {
        const raw = this.parse(line);
        if (raw === undefined) continue;
        const adapted = this.adapter.adapt(raw);
        this.accountError = adapted.accountError ?? this.accountError;
        if (adapted.draft !== undefined) this.draft(adapted.draft);
        for (const event of adapted.events) {
          this.context.onEvent(event);
          if (
            event instanceof ToolCallRequested &&
            this.limits &&
            ++this.toolCalls > this.limits.maxToolCalls
          )
            this.stopAt("turns");
        }
        if (adapted.result) this.settle(adapted.result);
      }
      await this.process.exited;
    } catch (error: unknown) {
      this.log.error("Live session failed", { error: errorMessage(error) });
    } finally {
      this.exited = true;
      if (this.drafting) this.draft("");
      const pending = this.pending;
      this.pending = null;
      pending?.reject(new ClaudeSessionError("Claude Code exited mid-answer", this.process.stderrTail()));
      this.log.info("Live session ended");
    }
  }

  /** The answer ran into its time or tool-call limit: it's interrupted, and fails as that limit. */
  private stopAt(limit: SessionLimitExceededError["limit"]): void {
    this.exceeded ??= limit;
    this.interrupt();
  }

  private settle(result: SessionResult): void {
    const pending = this.pending;
    this.pending = null;
    if (this.drafting) this.draft("");
    if (!pending) return;
    if (this.accountError) pending.reject(new ClaudeUnavailableError(`Claude Code: ${this.accountError}`));
    else if (this.exceeded) pending.reject(new SessionLimitExceededError(this.exceeded));
    else pending.resolve(result);
  }

  private draft(text: string): void {
    this.drafting = text !== "";
    const { phase, repoId } = this.context.source;
    this.deps.drafts.publish({ runId: this.context.runId, phase, ...(repoId ? { repoId } : {}), text });
  }

  private parse(line: string): unknown {
    if (!line.trim()) return undefined;
    try {
      return JSON.parse(line) as unknown;
    } catch {
      this.log.warn("Ignoring non-JSON line from Claude Code", { preview: line.slice(0, 120) });
      return undefined;
    }
  }
}
