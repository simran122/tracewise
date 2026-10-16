import type { z } from "zod";
import { StructuredOutputError } from "../core/errors.js";
import { toCliJsonSchema } from "../claude/json-schema.js";
import { ClaudeCommandBuilder, type SessionSpec } from "../claude/session-spec.js";
import type { SessionContext, SessionOutcome, SessionRunner } from "../claude/session-runner.js";
import type { PhasePromptFactory } from "../agents/phase-prompts.js";

export interface StructuredResult<TValue> {
  readonly value: TValue;
  readonly sessionId: string;
  readonly outcome: SessionOutcome;
}

const describeIssues = (error: z.ZodError): string[] =>
  error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);

/**
 * Runs a session that must return structured output, validates it with zod (including semantic refinements),
 * and asks the same session to correct invalid output up to `retries` times.
 */
export class StructuredSessionExecutor {
  constructor(
    private readonly runner: SessionRunner,
    private readonly prompts: PhasePromptFactory,
    private readonly retries: number,
  ) {}

  async execute<TValue>(
    spec: SessionSpec,
    jsonSchemaSource: z.ZodType,
    validator: z.ZodType<TValue>,
    context: SessionContext,
  ): Promise<StructuredResult<TValue>> {
    const jsonSchema = toCliJsonSchema(jsonSchemaSource);
    let currentSpec = ClaudeCommandBuilder.from(spec).structuredOutput(jsonSchema).value;
    let lastIssues: string[] = [];

    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const outcome = await this.runner.run(currentSpec, context);
      const parsed = validator.safeParse(outcome.result.structuredOutput);
      if (parsed.success) return { value: parsed.data, sessionId: outcome.result.sessionId, outcome };

      lastIssues =
        outcome.result.structuredOutput === undefined
          ? [`no structured output was returned (${outcome.result.subtype})`]
          : describeIssues(parsed.error);
      currentSpec = ClaudeCommandBuilder.from(currentSpec)
        .resume(outcome.result.sessionId)
        .withPrompt(this.prompts.correction(lastIssues)).value;
    }
    throw new StructuredOutputError("Agent output stayed invalid after corrections", lastIssues);
  }
}
