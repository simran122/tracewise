import { z } from "zod";
import { CONFIDENCE_LEVELS, SPECIALIST_NAMES, TEXT_LIMITS } from "../constants.js";

/**
 * Contracts the agents must return via `claude --json-schema`.
 * Objects are strict so the generated JSON Schema has `additionalProperties: false`.
 */

const text = z.string().min(1).max(TEXT_LIMITS.freeText);
const confidenceSchema = z.enum(CONFIDENCE_LEVELS);
const specialistSchema = z.enum(SPECIALIST_NAMES);

export const evidenceKindSchema = z.enum([
  "code",
  "log",
  "trace",
  "query",
  "browser",
  "ticket",
  "pipeline",
  "config",
  "web",
  "other",
]);

export const evidenceItemSchema = z.strictObject({
  kind: evidenceKindSchema,
  source: text.describe("Where it came from, e.g. repo id, log source, data source name, URL"),
  reference: text.describe("Precise pointer: repo:path:line, log timestamp, query, request id"),
  excerpt: z.string().max(TEXT_LIMITS.evidenceExcerpt).describe("Verbatim excerpt (redacted)"),
  observedAt: z.string().optional().describe("ISO-8601 instant with offset, when known"),
});

export const codeLocationSchema = z.strictObject({
  location: text.describe("repoId:path:line"),
  mechanism: text.describe("How this defect produces the symptom"),
});

export const ruledOutSchema = z.strictObject({
  hypothesis: text,
  how: text.describe("Evidence or experiment that disproved it"),
});

export const triagePlanSchema = z.strictObject({
  summary: text.describe("One paragraph restating the symptom precisely"),
  symptomClass: z.enum([
    "crash",
    "wrongOutput",
    "hang",
    "slowness",
    "flaky",
    "buildOrEnv",
    "uiOnly",
    "unknown",
  ]),
  assignments: z
    .array(
      z.strictObject({
        repoId: z.string().min(1),
        specialist: specialistSchema,
        focus: text.describe("What this specialist must establish in this repo"),
      }),
    )
    .min(1)
    .max(4),
  hypotheses: z.array(text).min(1).max(6),
  evidenceWindow: z
    .strictObject({ from: z.string().optional(), to: z.string().optional() })
    .describe("ISO-8601 instants bounding when the problem occurred, if known"),
  initialEvidence: z.array(evidenceItemSchema).max(10),
});

export const repoFindingsSchema = z.strictObject({
  repoId: z.string().min(1),
  specialist: specialistSchema,
  summary: text,
  rootCauseCandidate: codeLocationSchema.nullable(),
  evidence: z.array(evidenceItemSchema).max(25),
  proposedFix: z
    .strictObject({
      description: text,
      diff: z.string().max(TEXT_LIMITS.freeText).optional(),
      verification: z.array(text).min(1),
    })
    .nullable(),
  ruledOut: z.array(ruledOutSchema).max(10),
  openQuestions: z.array(text).max(10),
  confidence: confidenceSchema,
});

export const rcaReportSchema = z.strictObject({
  title: z.string().min(1).max(160),
  summary: text,
  impact: z.strictObject({
    environment: z.string().min(1),
    affected: text,
    since: z.string().optional(),
    severity: z.enum(["sev1", "sev2", "sev3", "sev4"]),
  }),
  timeline: z.array(z.strictObject({ at: z.string().optional(), event: text })).min(1),
  reproduction: z.strictObject({ steps: z.array(text).min(1), notes: z.string().optional() }),
  evidence: z.array(evidenceItemSchema).min(1).max(40),
  rootCause: codeLocationSchema,
  contributingFactors: z.array(text),
  fix: z.strictObject({
    // partial: a fix was applied but something still fails (set by the fix phase, never by the RCA itself).
    status: z.enum(["proposed", "applied", "partial", "none"]),
    changes: z.array(
      z.strictObject({ repoId: z.string().min(1), description: text, diff: z.string().optional() }),
    ),
    verification: z.array(text),
  }),
  prevention: z.array(text).min(1),
  related: z.array(text),
  ruledOut: z.array(ruledOutSchema),
  evidenceGaps: z.array(text),
  confidence: confidenceSchema,
  openQuestions: z.array(text),
});

export type EvidenceKind = z.infer<typeof evidenceKindSchema>;
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;
export type CodeLocation = z.infer<typeof codeLocationSchema>;
export type RuledOut = z.infer<typeof ruledOutSchema>;
export type TriagePlan = z.infer<typeof triagePlanSchema>;
export type RepoFindings = z.infer<typeof repoFindingsSchema>;
export type RcaReport = z.infer<typeof rcaReportSchema>;
