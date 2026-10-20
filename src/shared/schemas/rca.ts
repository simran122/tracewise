import { z } from "zod";
import { CONFIDENCE_LEVELS, SPECIALIST_NAMES, TEXT_LIMITS } from "../constants.js";

/**
 * Contracts the agents must return via `claude --json-schema`, and the shapes stored for each run.
 * Objects are strict so the generated JSON Schema has `additionalProperties: false`.
 *
 * Each agent report has a lean **output** contract (what an agent writes) and a **stored** shape that is a superset of
 * it, so runs saved before the contracts got leaner still load. Writing long JSON is most of a run's time, and long
 * payloads are where agents make JSON and schema mistakes: the output contracts keep only what the next step needs.
 */

/** Sizes of what agents write (P4d: about two-thirds of a run went into writing reports). */
export const REPORT_LIMITS = {
  excerpt: 600,
  findingsSummary: 1200,
  findingsEvidence: 8,
  triageEvidence: 5,
  rcaSummary: 1500,
  shortList: 5,
} as const;

const text = z.string().min(1).max(TEXT_LIMITS.freeText);
const shortText = z.string().min(1).max(400);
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
  dataSourceId: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "When it came from a data source: that source's name as data_sources_list gives it; omit otherwise",
    ),
});

/** The same item as written by an agent: only the lines that matter. */
export const evidenceItemOutputSchema = evidenceItemSchema.extend({
  excerpt: z
    .string()
    .max(REPORT_LIMITS.excerpt)
    .describe("Verbatim excerpt (redacted): only the lines that prove the point"),
});

export const codeLocationSchema = z.strictObject({
  location: text.describe("repoId:path:line"),
  mechanism: text.describe("How this defect produces the symptom"),
});

/** The RCA's root cause: the location and mechanism, plus the one sentence a reader scans first. */
const rootCauseSummarySchema = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "The root cause in one plain sentence (at most 200 characters): what broke and why, no file paths",
  );

/** Stored: `summary` is missing on RCAs from before it existed. */
export const rcaRootCauseSchema = codeLocationSchema.extend({ summary: rootCauseSummarySchema.optional() });

/** What the Lead or solo agent writes: the one-sentence summary is required. */
export const rcaRootCauseOutputSchema = codeLocationSchema.extend({ summary: rootCauseSummarySchema });

export const ruledOutSchema = z.strictObject({
  hypothesis: text,
  how: text.describe("Evidence or experiment that disproved it"),
});

/** Triage's best guess at the root cause, shown to you at once while specialists verify it. */
export const likelyCauseSchema = z.strictObject({
  statement: shortText.describe("The most likely root cause in one sentence"),
  location: z.string().max(200).nullable().describe("repoId:path:line when known"),
  confidence: confidenceSchema,
});

const triagePlanShape = {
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
};

/** Stored triage plan; `likelyCause` is missing on runs from before it existed. */
export const triagePlanSchema = z.strictObject({
  ...triagePlanShape,
  initialEvidence: z.array(evidenceItemSchema).max(10),
  likelyCause: likelyCauseSchema.nullable().optional(),
});

/** What triage writes. */
export const triagePlanOutputSchema = z.strictObject({
  ...triagePlanShape,
  initialEvidence: z.array(evidenceItemOutputSchema).max(REPORT_LIMITS.triageEvidence),
  likelyCause: likelyCauseSchema
    .nullable()
    .describe(
      "Your best guess at the root cause so far, shown to the user while specialists verify it; null if none",
    ),
});

const findingsShape = {
  repoId: z.string().min(1),
  specialist: specialistSchema,
  rootCauseCandidate: codeLocationSchema.nullable(),
  confidence: confidenceSchema,
};

/** Stored findings; `askOtherRepos` is missing on runs from before it existed. */
export const repoFindingsSchema = z.strictObject({
  ...findingsShape,
  summary: text,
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
  askOtherRepos: z.array(text).max(10).default([]),
});

/**
 * What a specialist writes. No diff: when you click Fix it, the agent edits the files and the app reads the diff from
 * git. Questions for you and questions for another repository's agent are separate, because only the second kind
 * is worth a cross-check round.
 */
export const repoFindingsOutputSchema = z.strictObject({
  ...findingsShape,
  summary: z
    .string()
    .min(1)
    .max(REPORT_LIMITS.findingsSummary)
    .describe("What you established, in a few sentences"),
  evidence: z
    .array(evidenceItemOutputSchema)
    .min(1)
    .max(REPORT_LIMITS.findingsEvidence)
    .describe("Only the key observations that establish or rule out the root cause"),
  proposedFix: z
    .strictObject({
      description: z.string().min(1).max(1500).describe("Which files change and how, in words (no diff)"),
      verification: z.array(text).min(1).max(REPORT_LIMITS.shortList),
    })
    .nullable(),
  ruledOut: z.array(ruledOutSchema).max(REPORT_LIMITS.shortList),
  openQuestions: z
    .array(text)
    .max(REPORT_LIMITS.shortList)
    .describe("Questions only the user can answer: product or environment decisions"),
  askOtherRepos: z
    .array(text)
    .max(3)
    .describe("Questions another repository's specialist could settle from its code; empty if none"),
});

/** An independent agent's check of the RCA's root cause: did a fresh look confirm it? */
export const rcaVerdictSchema = z.strictObject({
  verified: z.boolean().describe("True only if a fresh look confirmed the stated root cause with evidence"),
  confidence: confidenceSchema,
  note: text.describe("What was confirmed, or why it couldn't be / was refuted"),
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
  rootCause: rcaRootCauseSchema,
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
  /** Set by the independent verify step; absent on runs from before it existed. */
  verification: rcaVerdictSchema.optional(),
});

/**
 * What the Lead writes for the RCA: the narrative only. Evidence, the specialists' ruled-out hypotheses, open
 * questions and failed investigations are added in code from the checked findings (`assembleRca`), so they are never
 * re-typed (or mistyped) by a model.
 */
export const rcaNarrativeSchema = z.strictObject({
  title: z.string().min(1).max(160),
  summary: z.string().min(1).max(REPORT_LIMITS.rcaSummary),
  impact: rcaReportSchema.shape.impact,
  timeline: z
    .array(z.strictObject({ at: z.string().optional(), event: text }))
    .min(1)
    .max(8),
  reproduction: z.strictObject({ steps: z.array(text).min(1).max(8), notes: z.string().optional() }),
  rootCause: rcaRootCauseOutputSchema,
  contributingFactors: z.array(text).max(REPORT_LIMITS.shortList),
  fix: z.strictObject({
    status: z.enum(["proposed", "none"]),
    changes: z.array(z.strictObject({ repoId: z.string().min(1), description: text })).max(6),
    verification: z.array(text).max(6),
  }),
  prevention: z.array(text).min(1).max(REPORT_LIMITS.shortList),
  ruledOut: z
    .array(ruledOutSchema)
    .max(REPORT_LIMITS.shortList)
    .describe("Hypotheses you rejected while merging the findings; the specialists' own are added for you"),
  evidenceGaps: z.array(text).max(REPORT_LIMITS.shortList),
  confidence: confidenceSchema,
  openQuestions: z
    .array(text)
    .max(REPORT_LIMITS.shortList)
    .describe("Your own open questions; the specialists' are added for you"),
});

/**
 * What a single-repo solo investigation writes: the full RCA in one session (the narrative plus the evidence it
 * gathered itself). Used when the whole problem is in one repo, so no separate specialist/synthesis split is needed.
 */
export const soloRcaOutputSchema = rcaNarrativeSchema.extend({
  evidence: z.array(evidenceItemOutputSchema).min(1).max(40),
});

export type SoloRcaOutput = z.infer<typeof soloRcaOutputSchema>;
export type EvidenceKind = z.infer<typeof evidenceKindSchema>;
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;
export type CodeLocation = z.infer<typeof codeLocationSchema>;
export type RcaRootCause = z.infer<typeof rcaRootCauseSchema>;
export type RuledOut = z.infer<typeof ruledOutSchema>;
export type TriagePlan = z.infer<typeof triagePlanSchema>;
export type RepoFindings = z.infer<typeof repoFindingsSchema>;
export type RcaReport = z.infer<typeof rcaReportSchema>;
export type RcaVerdict = z.infer<typeof rcaVerdictSchema>;
export type RcaNarrative = z.infer<typeof rcaNarrativeSchema>;
export type RepoFindingsOutput = z.infer<typeof repoFindingsOutputSchema>;
export type LikelyCause = z.infer<typeof likelyCauseSchema>;
