import type { SpecialistName } from "../../shared/constants.js";
import {
  type EvidenceItem,
  type RcaNarrative,
  type RcaReport,
  type RepoFindings,
  type RuledOut,
  type TriagePlan,
  rcaReportSchema,
} from "../../shared/schemas/rca.js";
import { normaliseText, uniqueQuestions } from "../../shared/text.js";

/** The RCA's evidence limit (stored contract). */
const MAX_EVIDENCE = 40;

export interface FailedInvestigation {
  readonly repoId: string;
  readonly specialist: SpecialistName;
  readonly failure: string;
}

export interface RcaSources {
  readonly triage: TriagePlan;
  readonly findings: readonly RepoFindings[];
  readonly failed: readonly FailedInvestigation[];
}

/** First occurrence wins, in order. O(n). */
const uniqueBy = <T>(items: readonly T[], key: (item: T) => string): T[] => {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

/**
 * The RCA from the Lead's narrative plus what the specialists already established, merged in code (P4d): evidence,
 * ruled-out hypotheses and open questions are copied from checked findings instead of being re-typed by a model,
 * which was most of the RCA phase's time. Failed investigations become evidence gaps.
 */
export const assembleRca = (narrative: RcaNarrative, sources: RcaSources): RcaReport => {
  const { triage, findings, failed } = sources;
  const evidence = uniqueBy<EvidenceItem>(
    [...triage.initialEvidence, ...findings.flatMap((f) => f.evidence)],
    (item) => `${item.kind}\u0000${item.reference}`,
  ).slice(0, MAX_EVIDENCE);
  const ruledOut = uniqueBy<RuledOut>(
    [...narrative.ruledOut, ...findings.flatMap((f) => f.ruledOut)],
    (item) => normaliseText(item.hypothesis),
  );
  const openQuestions = uniqueQuestions([
    ...narrative.openQuestions,
    ...findings.flatMap((f) => f.openQuestions),
  ]);
  const evidenceGaps = [
    ...narrative.evidenceGaps,
    ...failed.map((inv) => `${inv.repoId} (${inv.specialist}) investigation failed: ${inv.failure}`),
  ];
  return rcaReportSchema.parse({
    ...narrative,
    evidence,
    ruledOut,
    openQuestions,
    evidenceGaps,
    related: [],
  });
};
