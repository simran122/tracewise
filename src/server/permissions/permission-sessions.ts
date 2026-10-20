import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RunMode } from "../../shared/constants.js";
import type { EventSource } from "../domain/run/run-events.js";
import type { EnvironmentProfile } from "../environment/environment-profile.js";

/** Everything a permission prompt from one Claude Code session is judged against. */
export interface SessionPermissionContext {
  readonly runId: string;
  /** The run's project: data tools only reach this project's sources in `environment`. */
  readonly projectId: string;
  readonly source: EventSource;
  readonly mode: RunMode;
  readonly environment: EnvironmentProfile;
  readonly repoPaths: readonly string[];
  /** The session's working directory: relative paths and `cd` in its commands start here. */
  readonly cwd: string;
  readonly trustedDocDomains: readonly string[];
  /** The run uses Claude Code's sandbox: a command that asks to leave it must ask you, in every mode. */
  readonly sandbox: boolean;
}

interface Entry {
  readonly token: Buffer;
  readonly context: SessionPermissionContext;
  /** Whose sessions these are: tokens are revoked together, per lease (see `SessionPolicyContext.lease`). */
  readonly lease: string;
}

/**
 * Issues one random token per Claude Code session. The approval bridge presents it, so the app knows which run,
 * phase, and repo a permission prompt came from. Tokens die with their lease.
 */
export class PermissionSessionRegistry {
  private readonly entries = new Map<string, Entry>();

  /** `/mode`: every session of the run judges its next prompt in the new mode. */
  setMode(runId: string, mode: RunMode): void {
    for (const [key, entry] of this.entries) {
      if (entry.context.runId === runId)
        this.entries.set(key, { ...entry, context: { ...entry.context, mode } });
    }
  }

  register(context: SessionPermissionContext, lease: string = context.runId): string {
    const token = randomBytes(32).toString("hex");
    this.entries.set(token.slice(0, 16), { token: Buffer.from(token), context, lease });
    return token;
  }

  resolve(token: string): SessionPermissionContext | null {
    const entry = this.entries.get(token.slice(0, 16));
    if (!entry) return null;
    const presented = Buffer.from(token);
    return presented.length === entry.token.length && timingSafeEqual(presented, entry.token)
      ? entry.context
      : null;
  }

  /** Revokes one lease's tokens: a run's own sessions (lease = run id), or the chat Lead kept open beside it. */
  revokeLease(lease: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.lease === lease) this.entries.delete(key);
    }
  }
}
