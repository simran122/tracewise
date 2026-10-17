import type { z } from "zod";
import type { AppConfig, SessionLimits } from "../core/config.js";
import type { StructuredSessionExecutor } from "../orchestrator/structured-session.js";
import { ClaudeCommandBuilder } from "./session-spec.js";

/** Small tasks need the fastest model, not the deepest. */
const QUICK_MODEL = "haiku";

/** No tools, so one answer (plus a correction or two) is all a task can take. */
const QUICK_LIMITS: SessionLimits = { maxToolCalls: 4, timeoutMs: 90_000 };

/**
 * Claude inside the app for small tasks (P4d), e.g. a run's title: a short Haiku session through the Claude Code CLI
 * on your subscription — never the Anthropic API. `--restricted` with no tools, skills or slash commands: the task
 * reads only its prompt and answers in the given schema. Same isolation as runs (project settings only, no MCP,
 * no auto-memory) because it goes through the same `ClaudeCommandBuilder` and session runner.
 */
export class QuickClaudeTasks {
  constructor(
    private readonly structured: StructuredSessionExecutor,
    private readonly config: Pick<AppConfig, "homeDir">,
  ) {}

  /** `runId` ties the session's logs to the run it's for. */
  async ask<TValue>(runId: string, prompt: string, schema: z.ZodType<TValue>): Promise<TValue> {
    const spec = new ClaudeCommandBuilder(this.config.homeDir, prompt, QUICK_MODEL)
      .restricted(true)
      .withoutTools().value;
    const { value } = await this.structured.execute(spec, schema, schema, {
      runId,
      source: { phase: "run" },
      limits: QUICK_LIMITS,
      signal: AbortSignal.timeout(QUICK_LIMITS.timeoutMs),
      onEvent: () => undefined,
    });
    return value;
  }
}
