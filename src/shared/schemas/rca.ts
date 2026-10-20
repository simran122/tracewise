import { z } from "zod";
import { CONFIDENCE_LEVELS, SPECIALIST_NAMES, TEXT_LIMITS } from "../constants.js";
import type { DataSourceKind } from "./data-source.js";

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
  "metric",
  "query",
  "cache",
  "browser",
  "ticket",
  "pipeline",
  "config",
  "web",
  "other",
]);

export const evidenceItemSchema = z.strictObject({
  kind: evidenceKindSchema.describe(
    'What it is: "log" server or pod logs and diagnostics · "query" a database read · "cache" Redis · "metric" Coroot or metrics · "trace" a request trace · "code" · "config" · "browser" · "web" a page or HTTP API · "other" only when none fits',
  ),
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

/**
 * What a data source's evidence is (lookup map). An agent's "other" from a source the run knows takes its source's
 * kind (run 97dbc07c: server and Redis reads all showed "other").
 */
export const EVIDENCE_KIND_OF_SOURCE: Readonly<Record<DataSourceKind, EvidenceKind>> = {
  postgres: "query",
  mongodb: "query",
  redis: "cache",
  coroot: "metric",
  server: "log",
  kubernetes: "log",
  api: "web",
};

/** Items with "other" replaced by their data source's kind, when `sourceKinds` knows the source. */
export const withSourceKinds = <T extends EvidenceItem>(
  items: readonly T[],
  sourceKinds: ReadonlyMap<string, DataSourceKind>,
): T[] =>
  items.map((item) => {
    const source = item.kind === "other" && item.dataSourceId ? sourceKinds.get(item.dataSourceId) : undefined;
    return source ? { ...item, kind: EVIDENCE_KIND_OF_SOURCE[source] } : item;
  });

/** The same item as written by an agent: only the lines that matter. */
export const evidenceItemOutputSchema = evidenceItemSchema.extend({
  excerpt: z
    .string()
    .max(REPORT_LIMITS.excerpt)
    .describe("Verbatim excerpt (redacted): only the lines that prove the point"),
});

/** A code location as `repoId:path[:line[-line]]`: the only shape shown as a file pointer. */
export interface CodeLocationParts {
  readonly repoId: string;
  readonly path: string;
  readonly line: string | null;
}

const CODE_LOCATION = /^([\w.-]+):([^\s:]+)(?::(\d+(?:-\d+)?))?$/u;

/**
 * The parts of a location that really is `repoId:path[:line]`, or null for anything else (run 97dbc07c stored
 * "parallels-b-v2-0:operational — prl-dev-1 … :22 (not in source code)", which isn't a place in any file).
 */
export const parseCodeLocation = (location: string): CodeLocationParts | null => {
  const match = CODE_LOCATION.exec(location.trim());
  if (!match?.[1] || !match[2]) return null;
  return { repoId: match[1], path: match[2], line: match[3] ?? null };
};

/**
 * Where a root cause is: a code location, or "" when the cause isn't in code (operational, inconclusive). Stored
 * RCAs from before this rule may hold prose here: the UI shows only a parsed location as a file pointer.
 */
const locationSchema = z
  .string()
  .max(TEXT_LIMITS.freeText)
  .describe(
    'repoId:path:line of the code at fault, nothing else; "" when the cause isn\'t in code (operational: config, infra, network) or is inconclusive. Say those in the summary and mechanism, never here',
  );

export const codeLocationSchema = z.strictObject({
  location: locationSchema,
  mechanism: text.describe("How this defect produces the symptom"),
});

/** A root cause in one line for prompts and digests: "repo:path:line — mechanism", or the mechanism alone. */
export const rootCauseLine = (cause: { readonly location: string; readonly mechanism: string }): string =>
  cause.location ? `${cause.location} — ${cause.mechanism}` : cause.mechanism;

/** The RCA's root cause: the location and mechanism, plus the one sentence a reader scans first. */
const rootCauseSummarySchema = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "The root cause in one plain sentence (at most 200 characters): what broke and why, no file paths",
  );

/**
 * found: the evidence establishes the root cause · inconclusive: it doesn't (sources unreachable, missing access),
 * so the RCA says what blocked it instead of guessing, and Fix it stays off.
 */
export const ROOT_CAUSE_KINDS = ["found", "inconclusive"] as const;
export type RootCauseKind = (typeof ROOT_CAUSE_KINDS)[number];

const rootCauseKindSchema = z
  .enum(ROOT_CAUSE_KINDS)
  .describe(
    '"found" only when the evidence establishes the root cause; "inconclusive" when gaps (unreachable sources, missing access) prevent a conclusion',
  );

/** Stored: `summary` and `kind` are missing on RCAs from before they existed (those all claimed a root cause). */
export const rcaRootCauseSchema = codeLocationSchema.extend({
  summary: rootCauseSummarySchema.optional(),
  kind: z.enum(ROOT_CAUSE_KINDS).default("found"),
});

/** What the Lead or solo agent writes: the one-sentence summary and the kind are required. */
export const rcaRootCauseOutputSchema = codeLocationSchema.extend({
  kind: rootCauseKindSchema,
  summary: rootCauseSummarySchema,
});

/**
 * What a fix entry asks for. Only "code" changes are applied by Fix it; "operational" (config, infra, a restart, the
 * user's own network) and "none" (this repo needs nothing) are for you to read.
 */
export const FIX_CHANGE_KINDS = ["code", "operational", "none"] as const;
export type FixChangeKind = (typeof FIX_CHANGE_KINDS)[number];

const fixChangeKindSchema = z
  .enum(FIX_CHANGE_KINDS)
  .describe(
    '"code": an edit in this repo · "operational": config, infra or network, no code · "none": no change here',
  );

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

/** Sizes of a cross-check's answer: only what changed. */
export const DELTA_LIMITS = { note: 400, evidence: 4, shortList: 3 } as const;

/**
 * What a specialist writes in the cross-check round: only what changed since its findings (run 97dbc07c: a full
 * rewrite re-checked what was ruled out and turned a side remark into the fix target). Merged into its findings by
 * the app; everything it doesn't mention stays as it was.
 */
export const findingsDeltaSchema = z.strictObject({
  repoId: z.string().min(1),
  specialist: specialistSchema,
  rootCause: z
    .enum(["keep", "replace", "withdraw"])
    .describe(
      "keep: your root-cause candidate stands · replace: use newRootCauseCandidate · withdraw: it no longer holds and you have none",
    ),
  newRootCauseCandidate: codeLocationSchema
    .nullable()
    .describe("Only with rootCause 'replace'; otherwise null"),
  confidence: confidenceSchema.nullable().describe("Your confidence if it changed; null keeps it"),
  note: z
    .string()
    .max(DELTA_LIMITS.note)
    .nullable()
    .describe("What changed and why, in one or two sentences; null when nothing changed"),
  evidence: z
    .array(evidenceItemOutputSchema)
    .max(DELTA_LIMITS.evidence)
    .describe("New evidence only: never repeat what you reported before"),
  ruledOut: z.array(ruledOutSchema).max(DELTA_LIMITS.shortList).describe("Newly ruled out only"),
  openQuestions: z
    .array(text)
    .max(DELTA_LIMITS.shortList)
    .describe("New questions only the user can answer; empty if none"),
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
    since: z
      .string()
      .optional()
      .describe("When the problem started, as an ISO-8601 instant with offset; omit it when unknown"),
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
      z.strictObject({
        repoId: z.string().min(1),
        // Entries from before kinds existed were all applied as code.
        kind: z.enum(FIX_CHANGE_KINDS).default("code"),
        description: text,
        diff: z.string().optional(),
      }),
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
  /** You approved the Lead's correction from chat: this RCA replaced the earlier one (no versions are kept). */
  revisedFromChat: z
    .strictObject({ at: z.string(), whatChanged: z.array(z.string().min(1).max(200)).max(5) })
    .optional(),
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
    changes: z
      .array(z.strictObject({ repoId: z.string().min(1), kind: fixChangeKindSchema, description: text }))
      .max(6),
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

/** At most this many "what changed" lines with an RCA revision, each one short. */
export const REVISION_LIMITS = { whatChanged: 5, line: 200 } as const;

/**
 * The Lead's correction of a finished RCA from chat (the `rca_propose_revision` tool): the full revised RCA in the
 * same contract a solo investigation writes (root-cause kind, fix change kinds, evidence), and what changed. You
 * approve it before it replaces the stored RCA.
 */
export const rcaRevisionSchema = z.strictObject({
  rca: soloRcaOutputSchema.describe("The complete revised RCA: every section, not only what changed"),
  whatChanged: z
    .array(z.string().min(1).max(REVISION_LIMITS.line))
    .min(1)
    .max(REVISION_LIMITS.whatChanged)
    .describe("What this revision changes and why, one short line each"),
});

export type RcaRevision = z.infer<typeof rcaRevisionSchema>;

/** The RCA's headline facts, before and after: what a revision's compact diff compares. */
export const rcaHeadlineSchema = z.strictObject({
  title: z.string(),
  rootCause: z.string(),
  confidence: z.string(),
  fixes: z.array(z.string()),
});
export type RcaHeadline = z.infer<typeof rcaHeadlineSchema>;

export const rcaHeadline = (rca: RcaReport): RcaHeadline => ({
  title: rca.title,
  rootCause:
    rca.rootCause.kind === "inconclusive"
      ? `Inconclusive: ${rca.rootCause.summary ?? rca.rootCause.mechanism}`
      : `${rca.rootCause.summary ?? rca.rootCause.mechanism}${rca.rootCause.location ? ` (${rca.rootCause.location})` : ""}`,
  confidence: rca.confidence,
  fixes: rca.fix.changes.map((change) => `${change.repoId} (${change.kind}): ${change.description}`),
});

/** What an RCA revision's approval holds: what changed, the stored RCA's headline, and the full revised RCA. */
export const rcaRevisionInputSchema = z.strictObject({
  whatChanged: z.array(z.string()),
  before: rcaHeadlineSchema,
  revised: rcaReportSchema,
});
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
export type FindingsDelta = z.infer<typeof findingsDeltaSchema>;
export type LikelyCause = z.infer<typeof likelyCauseSchema>;
export type FixChange = RcaReport["fix"]["changes"][number];

/** The changes Fix it applies: code edits only, never operational notes or "no change" entries. */
export const codeChanges = (rca: Pick<RcaReport, "fix">): FixChange[] =>
  rca.fix.changes.filter((change) => change.kind === "code");

/**
 * Why Fix it is off for this RCA, or null when it may run (lookup list, first match wins). An inconclusive or
 * low-confidence root cause isn't something to edit code for: 47 minutes of run 97dbc07c went into exactly that.
 */
const FIX_BLOCKERS: readonly { readonly applies: (rca: RcaReport) => boolean; readonly reason: string }[] = [
  {
    applies: (rca) => rca.rootCause.kind === "inconclusive",
    reason: "The RCA is inconclusive: find the root cause first.",
  },
  {
    applies: (rca) => rca.confidence === "low",
    reason: "Low-confidence RCA: confirm the root cause first.",
  },
  { applies: (rca) => codeChanges(rca).length === 0, reason: "This RCA proposes no code change to apply." },
];

export const fixBlockReason = (rca: RcaReport): string | null =>
  FIX_BLOCKERS.find((blocker) => blocker.applies(rca))?.reason ?? null;
