import type { z } from "zod";
import type { ClaudeAuthMonitor } from "../claude/claude-auth.js";
import type { LiveSessionContext } from "../claude/live-session.js";
import type { SessionSpec } from "../claude/session-spec.js";
import { ClaudeCommandBuilder } from "../claude/session-spec.js";
import type { LiveSession } from "../application/lead-sessions.js";
import type { SessionLimits } from "../core/config.js";
import { ClaudeUnavailableError, StructuredOutputError } from "../core/errors.js";

/** Reads are quick; a small, fast model is enough. */
const INTEGRATION_MODEL = "haiku";

/** A read is a lookup or two then the structured answer. */
const INTEGRATION_LIMITS: SessionLimits = { maxToolCalls: 12, timeoutMs: 120_000 };

/** Let the warm process (and its MCP servers) go after this long idle, so it doesn't hold them open forever. */
const IDLE_MS = 5 * 60_000;

const describeIssues = (error: z.ZodError): string[] =>
  error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);

const correction = (issues: readonly string[]): string =>
  `Your last reply didn't match the required JSON schema: ${issues.join("; ")}. Reply again with ONLY valid JSON that matches the schema.`;

export interface IntegrationSessionDeps {
  /** Starts a warm Claude Code session (the container knows the launcher, CLI and drafts). */
  readonly open: (spec: SessionSpec, context: LiveSessionContext) => LiveSession;
  readonly auth: Pick<ClaudeAuthMonitor, "check">;
  readonly homeDir: string;
  /** The read tools this integration may use; everything else is auto-denied. */
  readonly allowedTools: readonly string[];
  /** CLI JSON schema (draft-07) every answer must match. */
  readonly jsonSchema: Readonly<Record<string, unknown>>;
}

/**
 * A warm, read-only query session over one of your authenticated Claude Code MCP integrations (Jira today).
 *
 * The first query boots a `claude` process with `--setting-sources user` (so it reuses your stored OAuth — spike #9)
 * and only the given read tools; the process is then kept open, so later queries skip the ~10 s process + MCP boot
 * and answer in a second or two. It can read and never write. Runs stay fully isolated; this is the only place
 * Tracewise reuses your MCP servers (PLAN §10; proxy-only + warm-session decision, 2026-10-19). One query at a time.
 */
export class IntegrationSession {
  private session: LiveSession | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: IntegrationSessionDeps) {}

  /** One structured query, serialized onto the warm session. Spawns or respawns the process as needed. */
  ask<TValue>(prompt: string, validator: z.ZodType<TValue>): Promise<TValue> {
    const result = this.queue.then(() => this.run(prompt, validator));
    // Keep the queue flowing whether or not this call succeeds.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Lets the warm process exit; the next query starts a fresh one. */
  close(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.session?.close();
    this.session = null;
  }

  private async run<TValue>(prompt: string, validator: z.ZodType<TValue>): Promise<TValue> {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const session = this.ensure();
    try {
      const first = await session.send(prompt, AbortSignal.timeout(INTEGRATION_LIMITS.timeoutMs), INTEGRATION_LIMITS);
      const parsed = validator.safeParse(first.structuredOutput);
      if (parsed.success) return parsed.data;
      const retry = await session.send(
        correction(describeIssues(parsed.error)),
        AbortSignal.timeout(INTEGRATION_LIMITS.timeoutMs),
        INTEGRATION_LIMITS,
      );
      const reparsed = validator.safeParse(retry.structuredOutput);
      if (reparsed.success) return reparsed.data;
      throw new StructuredOutputError("Integration query output stayed invalid", describeIssues(reparsed.error));
    } catch (error: unknown) {
      if (error instanceof ClaudeUnavailableError) void this.deps.auth.check();
      if (!this.session?.alive) this.session = null; // a dead process: the next query respawns
      throw error;
    } finally {
      this.scheduleIdleClose();
    }
  }

  private ensure(): LiveSession {
    if (this.session?.alive) return this.session;
    const spec = new ClaudeCommandBuilder(this.deps.homeDir, "", INTEGRATION_MODEL)
      .settingSources(["user"]) // reuse your authenticated MCP servers; auto-memory stays off (always in --settings)
      .mcpConfigs([], false) // strict off so those servers load; no ad-hoc config is injected
      .permissions({ mode: "manual", allowedTools: this.deps.allowedTools, disallowedTools: [], prompts: "none" })
      .structuredOutput(this.deps.jsonSchema).value;
    this.session = this.deps.open(spec, {
      runId: "integration",
      source: { phase: "run" },
      onEvent: () => undefined,
    });
    return this.session;
  }

  private scheduleIdleClose(): void {
    if (this.idle || !this.session) return;
    this.idle = setTimeout(() => {
      this.close();
    }, IDLE_MS);
    this.idle.unref();
  }
}
