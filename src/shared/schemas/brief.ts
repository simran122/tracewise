import { z } from "zod";
import { CONFIDENCE_LEVELS, ENVIRONMENT_KINDS } from "../constants.js";

/**
 * The Run Brief: the only context shared between isolated agents (PLAN §8a-bis).
 * Curated by the Lead; agents never see each other's raw output.
 */

export const BRIEF_LIMITS = { facts: 24, statement: 400, evidence: 300, questions: 10 } as const;

export const briefFactSchema = z.strictObject({
  id: z.string(),
  statement: z.string().max(BRIEF_LIMITS.statement),
  evidence: z.string().max(BRIEF_LIMITS.evidence),
  source: z.strictObject({ agent: z.string(), repoId: z.string().nullable() }),
  confidence: z.enum(CONFIDENCE_LEVELS),
});

export const briefHypothesisSchema = z.strictObject({
  statement: z.string(),
  status: z.enum(["open", "supported", "refuted"]),
  note: z.string().nullable(),
});

export const runBriefSchema = z.strictObject({
  environment: z.enum(ENVIRONMENT_KINDS),
  summary: z.string(),
  constraints: z.array(z.string()),
  hypotheses: z.array(briefHypothesisSchema),
  facts: z.array(briefFactSchema).max(BRIEF_LIMITS.facts),
  openQuestions: z.array(z.string()).max(BRIEF_LIMITS.questions),
  crossChecked: z.boolean(),
});

export type BriefFact = z.infer<typeof briefFactSchema>;
export type BriefHypothesis = z.infer<typeof briefHypothesisSchema>;
export type RunBriefDto = z.infer<typeof runBriefSchema>;
