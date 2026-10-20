/** Base class for every expected failure in the domain. Unexpected failures stay plain `Error`. */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ValidationError extends DomainError {
  readonly code = "VALIDATION_FAILED";
  /** Problems by input (e.g. { passphrase: "…" } or { "repos.0.localPath": "…" }), so a form shows each under its field. */
  readonly fields: Readonly<Record<string, string>>;

  /** `field`: the one input this message belongs to. `fields`: several inputs, each with its own message. */
  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly field?: string;
      readonly fields?: Readonly<Record<string, string>>;
    },
  ) {
    super(message, options);
    this.fields = options?.fields ?? (options?.field ? { [options.field]: message } : {});
  }
}

export class IllegalStateTransitionError extends DomainError {
  readonly code = "ILLEGAL_STATE_TRANSITION";

  constructor(
    readonly from: string,
    readonly action: string,
  ) {
    super(`Cannot ${action} while run is ${from}`);
  }
}

export class NotFoundError extends DomainError {
  readonly code = "NOT_FOUND";
}

/** The thing being created already exists (e.g. a project id taken by another project). */
export class ConflictError extends DomainError {
  readonly code = "CONFLICT";
}

export class ClaudeSessionError extends DomainError {
  readonly code = "CLAUDE_SESSION_FAILED";

  constructor(
    message: string,
    readonly stderrTail: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Claude Code can't be used: signed out, not on your subscription, a usage limit, or the CLI won't run. */
export class ClaudeUnavailableError extends DomainError {
  readonly code = "CLAUDE_UNAVAILABLE";
}

/** Tracewise's own Atlassian login can't be used: not connected, expired, refused, or the server can't be reached. */
export class AtlassianUnavailableError extends DomainError {
  readonly code = "ATLASSIAN_UNAVAILABLE";
}

/** An approved Jira action was tried and didn't land; the reason is on the approval, with Send again (PLAN §9.3). */
export class JiraActionFailedError extends DomainError {
  readonly code = "JIRA_ACTION_FAILED";
}

export class StructuredOutputError extends DomainError {
  readonly code = "STRUCTURED_OUTPUT_INVALID";

  constructor(
    message: string,
    readonly issues: readonly string[],
  ) {
    super(message);
  }
}

export class SessionLimitExceededError extends DomainError {
  readonly code = "SESSION_LIMIT_EXCEEDED";

  constructor(readonly limit: "timeout" | "turns") {
    super(limit === "timeout" ? "Session exceeded its time limit" : "Session exceeded its turn limit");
  }
}

export class RunStoppedError extends DomainError {
  readonly code = "RUN_STOPPED";
}

/** What a hard-stopped agent's lane says (and what synthesis lists under evidence gaps). */
export const STOPPED_BY_YOU = "Stopped by you";

/**
 * You (or the Lead, on your request) stopped one agent of a run; the run and its other agents go on. `wrapUp`: it is
 * asked to report what it found first; `stop`: it ends at once.
 */
export class AgentStoppedError extends DomainError {
  readonly code = "AGENT_STOPPED";

  constructor(readonly how: "wrapUp" | "stop") {
    super(how === "wrapUp" ? "Asked to report now" : STOPPED_BY_YOU);
  }
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The message plus its cause, for errors that hide the reason there: Node's `fetch` says only "fetch failed" and
 * keeps "connect ECONNREFUSED …" in `cause`.
 */
export const errorWithCause = (error: unknown): string => {
  const message = errorMessage(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  return cause && !message.includes(cause) ? `${message}: ${cause}` : message;
};

/** Sign-in needed, or the credentials didn't match. */
export class UnauthenticatedError extends DomainError {
  readonly code = "UNAUTHENTICATED";
}

/** Too many failed sign-ins: try again after a pause. */
export class TooManyAttemptsError extends DomainError {
  readonly code = "TOO_MANY_ATTEMPTS";

  constructor(readonly retryAfterSeconds: number) {
    super(`Too many failed sign-ins. Try again in ${retryAfterSeconds} seconds.`);
  }
}
