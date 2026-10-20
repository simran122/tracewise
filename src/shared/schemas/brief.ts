import { z } from "zod";
import { CONFIDENCE_LEVELS, ENVIRONMENT_KINDS } from "../constants.js";

/**
 * The Run Brief: the only context shared between isolated agents (PLAN §8a-bis).
 * Curated by the Lead; agents never see each other's raw output.
 */

export const BRIEF_LIMITS = {
  facts: 24,
  statement: 400,
  evidence: 300,
  questions: 10,
  /** "Already checked" lines (from the run's evidence ledger), newest kept. */
  checks: 12,
  /** What the Lead concluded with you in chat while the run was live, newest kept. */
  chatNotes: 8,
} as const;

/**
 * One data check the run already made (source + check + when + a one-line result), curated from the evidence ledger
 * so agents don't repeat it. Metadata only: never the raw tool output.
 */
export const briefCheckSchema = z.strictObject({
  /** Hash of the ledger key (tool + normalised arguments): one line per distinct check. */
  key: z.string(),
  source: z.string().nullable(),
  check: z.string(),
  at: z.string(),
  result: z.string(),
});

/** A conclusion from your chat with the Lead during the run, kept for the chat after it (Lead prompts only). */
export const briefChatNoteSchema = z.strictObject({
  at: z.string(),
  asked: z.string(),
  concluded: z.string(),
});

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
  /** Missing on briefs stored before the evidence ledger (2026-10-20). */
  checked: z.array(briefCheckSchema).max(BRIEF_LIMITS.checks).default([]),
  chatNotes: z.array(briefChatNoteSchema).max(BRIEF_LIMITS.chatNotes).default([]),
});

export type BriefFact = z.infer<typeof briefFactSchema>;
export type BriefCheck = z.infer<typeof briefCheckSchema>;
export type BriefChatNote = z.infer<typeof briefChatNoteSchema>;
export type BriefHypothesis = z.infer<typeof briefHypothesisSchema>;
export type RunBriefDto = z.infer<typeof runBriefSchema>;
