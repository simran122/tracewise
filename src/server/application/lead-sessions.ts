import type { ClaudeAuthMonitor } from "../claude/claude-auth.js";
import type { ClaudeLiveSession, LiveSessionContext } from "../claude/live-session.js";
import type { SessionSpec } from "../claude/session-spec.js";
import type { SessionResult } from "../claude/stream-json-adapter.js";
import type { SessionLimits } from "../core/config.js";
import { ClaudeUnavailableError } from "../core/errors.js";

/** What LeadSessions needs from a live Claude Code session. */
export type LiveSession = Pick<ClaudeLiveSession, "alive" | "send" | "close">;

/** The lease (`SessionPolicyContext.lease`) of a run's chat Lead: its token and files, apart from the run's own. */
export const chatLease = (runId: string): string => `${runId}:chat`;

export interface LeadSessionsDeps {
  /** Starts a live Claude Code session (factory: the container knows the launcher, CLI and drafts). */
  readonly open: (spec: SessionSpec, context: LiveSessionContext) => LiveSession;
  /** Frees a run's chat Lead resources (its `chatLease`: permission token, MCP config, skills) once it's closed. */
  readonly release: (runId: string) => void;
  readonly auth: Pick<ClaudeAuthMonitor, "check">;
  readonly idleMs: number;
}

interface OpenLead {
  readonly session: LiveSession;
  /** What it was started with (see `turn`). */
  readonly setup: string;
  idle: ReturnType<typeof setTimeout> | null;
}

/**
 * The Lead of each finished run you're chatting with, kept open between your messages (fast chat, P4d): one warm
 * `claude` process per run instead of starting it and reloading the session for every message. It closes after
 * `idleMs` without a message, before Fix it starts, and when the app stops; the next message resumes it.
 */
export class LeadSessions {
  private readonly leads = new Map<string, OpenLead>();

  constructor(private readonly deps: LeadSessionsDeps) {}

  /**
   * One answer from the run's Lead. `setup` names what the Lead runs with (chat model, effort, Chrome, skills, the
   * project…): an open Lead started with another setup is replaced, so a change in Settings reaches it. `spec` is only
   * called to open a session (its permission token and MCP config are made once per process); `prompt` learns
   * whether this turn opened it. A Lead that died or was signed out is dropped, so the next message starts afresh.
   */
  async turn(
    runId: string,
    setup: string,
    spec: () => SessionSpec,
    context: LiveSessionContext,
    prompt: (opened: boolean) => string,
    signal: AbortSignal,
    limits: SessionLimits,
  ): Promise<SessionResult> {
    const { lead, opened } = this.lead(runId, setup, spec, context);
    if (lead.idle) clearTimeout(lead.idle);
    lead.idle = null;
    try {
      // A Lead that is already open has the context: the caller sends only what's new.
      return await lead.session.send(prompt(opened), signal, limits);
    } catch (error: unknown) {
      if (error instanceof ClaudeUnavailableError) {
        void this.deps.auth.check();
        this.retire(runId, lead);
      }
      throw error;
    } finally {
      // Closed while it answered (Fix it, a sign-out): it was released then, and must not close its successor.
      if (this.leads.get(runId) === lead) {
        if (lead.session.alive) {
          lead.idle = setTimeout(() => {
            this.retire(runId, lead);
          }, this.deps.idleMs);
          lead.idle.unref();
        } else this.drop(runId, lead);
      }
    }
  }

  /** Closes the run's Lead if it's open (its process exits on its own) and frees its resources. */
  close(runId: string): void {
    const lead = this.leads.get(runId);
    if (lead) this.retire(runId, lead);
  }

  closeAll(): void {
    for (const runId of [...this.leads.keys()]) this.close(runId);
  }

  private lead(
    runId: string,
    setup: string,
    spec: () => SessionSpec,
    context: LiveSessionContext,
  ): { readonly lead: OpenLead; readonly opened: boolean } {
    const open = this.leads.get(runId);
    if (open?.session.alive && open.setup === setup) return { lead: open, opened: false };
    if (open) this.retire(runId, open);
    const lead: OpenLead = { session: this.deps.open(spec(), context), setup, idle: null };
    this.leads.set(runId, lead);
    return { lead, opened: true };
  }

  /** Closes this Lead (if it's still the run's) and frees its resources. */
  private retire(runId: string, lead: OpenLead): void {
    if (this.leads.get(runId) !== lead) return;
    lead.session.close();
    this.drop(runId, lead);
  }

  private drop(runId: string, lead: OpenLead): void {
    if (lead.idle) clearTimeout(lead.idle);
    if (this.leads.get(runId) !== lead) return;
    this.leads.delete(runId);
    this.deps.release(runId);
  }
}
