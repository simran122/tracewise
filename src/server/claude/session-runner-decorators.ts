import {
  ClaudeSessionError,
  ClaudeUnavailableError,
  SessionLimitExceededError,
  errorMessage,
} from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { ToolCallRequested } from "../domain/run/run-events.js";
import type { ClaudeAuthMonitor } from "./claude-auth.js";
import type { SessionSpec } from "./session-spec.js";
import type { SessionContext, SessionOutcome, SessionRunner } from "./session-runner.js";

/** Decorator: aborts the session when it exceeds `limits.timeoutMs` of wall-clock time. */
export class TimeoutSessionRunner implements SessionRunner {
  constructor(private readonly inner: SessionRunner) {}

  async run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new SessionLimitExceededError("timeout"));
    }, context.limits.timeoutMs);
    try {
      return await this.inner.run(spec, {
        ...context,
        signal: AbortSignal.any([context.signal, controller.signal]),
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Decorator: aborts the session once it has requested more than `limits.maxToolCalls` tool calls. */
export class ToolCallLimitSessionRunner implements SessionRunner {
  constructor(private readonly inner: SessionRunner) {}

  async run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    const controller = new AbortController();
    let toolCalls = 0;
    return this.inner.run(spec, {
      ...context,
      signal: AbortSignal.any([context.signal, controller.signal]),
      onEvent: (event) => {
        context.onEvent(event);
        if (event instanceof ToolCallRequested && ++toolCalls > context.limits.maxToolCalls) {
          controller.abort(new SessionLimitExceededError("turns"));
        }
      },
    });
  }
}

/** Decorator: a session that hits an account error (signed out, usage limit) re-checks Claude's sign-in at once. */
export class ClaudeAuthWatchSessionRunner implements SessionRunner {
  constructor(
    private readonly inner: SessionRunner,
    private readonly auth: Pick<ClaudeAuthMonitor, "check">,
  ) {}

  async run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    try {
      return await this.inner.run(spec, context);
    } catch (error: unknown) {
      if (error instanceof ClaudeUnavailableError) void this.auth.check();
      throw error;
    }
  }
}

/** Decorator: structured start / finish / failure logging with run correlation. */
export class LoggingSessionRunner implements SessionRunner {
  constructor(
    private readonly inner: SessionRunner,
    private readonly logger: Logger,
  ) {}

  async run(spec: SessionSpec, context: SessionContext): Promise<SessionOutcome> {
    const log = this.logger.child({
      runId: context.runId,
      phase: context.source.phase,
      repoId: context.source.repoId,
      agent: spec.agent,
    });
    const startedAt = Date.now();
    log.info("Session starting", { cwd: spec.cwd, model: spec.model, resume: spec.resumeSessionId !== null });
    try {
      const outcome = await this.inner.run(spec, context);
      log.info("Session finished", {
        sessionId: outcome.result.sessionId,
        turns: outcome.result.numTurns,
        isError: outcome.result.isError,
        elapsedMs: Date.now() - startedAt,
      });
      return outcome;
    } catch (error: unknown) {
      log.error("Session failed", {
        error: errorMessage(error),
        stderrTail: error instanceof ClaudeSessionError ? error.stderrTail.slice(-2000) : undefined,
        elapsedMs: Date.now() - startedAt,
      });
      throw error;
    }
  }
}
