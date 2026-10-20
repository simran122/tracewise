import type { RunMode } from "../../shared/constants.js";
import type { EnvironmentProfile } from "../environment/environment-profile.js";
import type { EventSource } from "../domain/run/run-events.js";

/** One tool call Claude Code wants to make, plus everything needed to judge it. */
export interface PermissionRequest {
  readonly runId: string;
  /** The run's project: a confirmation can check project-scoped state (e.g. a host already approved). */
  readonly projectId: string;
  readonly source: EventSource;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly toolUseId: string | null;
  readonly mode: RunMode;
  readonly environment: EnvironmentProfile;
  /** Absolute paths agents may touch: the project's repos. */
  readonly repoPaths: readonly string[];
  /** The session's working directory: relative paths and `cd` in its commands start here. */
  readonly cwd: string;
  readonly trustedDocDomains: readonly string[];
  /** The run uses Claude Code's sandbox (your choice for this run). */
  readonly sandbox: boolean;
}

export type Verdict =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly message: string }
  /** `always`: the user is asked even in Auto mode (confirmations, production app calls). */
  | { readonly kind: "ask"; readonly reason: string; readonly always?: true };

export const allow = (): Verdict => ({ kind: "allow" });
export const deny = (message: string): Verdict => ({ kind: "deny", message });
export const ask = (reason: string): Verdict => ({ kind: "ask", reason });
/** A question Auto mode never answers itself. */
export const askAlways = (reason: string): Verdict => ({ kind: "ask", reason, always: true });

/**
 * Chain of Responsibility. Each handler returns a verdict or `null` to pass the request on.
 * An "ask" verdict skips straight to the terminal (human approval) handler.
 */
export abstract class PermissionHandler {
  private next: PermissionHandler | null = null;

  setNext(handler: PermissionHandler): PermissionHandler {
    this.next = handler;
    return handler;
  }

  async handle(request: PermissionRequest): Promise<Verdict> {
    const verdict = await this.evaluate(request);
    if (verdict) return verdict;
    return this.next ? this.next.handle(request) : deny("No rule allowed this action.");
  }

  protected abstract evaluate(request: PermissionRequest): Verdict | null | Promise<Verdict | null>;
}

/** Helpers shared by handlers. */
export const stringInput = (request: PermissionRequest, key: string): string | null => {
  const value = request.input[key];
  return typeof value === "string" ? value : null;
};

export const isBash = (request: PermissionRequest): boolean => request.toolName === "Bash";
