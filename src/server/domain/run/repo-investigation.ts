import type { SpecialistName } from "../../../shared/constants.js";
import type { RepoFix } from "../../../shared/schemas/fix.js";
import type { FindingsDelta, RepoFindings } from "../../../shared/schemas/rca.js";
import { IllegalStateTransitionError } from "../../core/errors.js";

/** Stored findings caps (repoFindingsSchema). */
const MAX_EVIDENCE = 25;
const MAX_LIST = 10;

const appendUnique = <T>(
  items: readonly T[],
  added: readonly T[],
  keyOf: (item: T) => string,
  max: number,
): T[] => {
  const seen = new Set(items.map(keyOf));
  return [...items, ...added.filter((item) => !seen.has(keyOf(item)))].slice(0, max);
};

const ROOT_CAUSE: Readonly<
  Record<
    FindingsDelta["rootCause"],
    (current: RepoFindings, delta: FindingsDelta) => RepoFindings["rootCauseCandidate"]
  >
> = {
  keep: (current) => current.rootCauseCandidate,
  replace: (current, delta) => delta.newRootCauseCandidate ?? current.rootCauseCandidate,
  withdraw: () => null,
};

/** The findings after a cross-check: the candidate per the delta, new items appended, the note added to the summary. */
export const mergeFindingsDelta = (current: RepoFindings, delta: FindingsDelta): RepoFindings => ({
  ...current,
  rootCauseCandidate: ROOT_CAUSE[delta.rootCause](current, delta),
  confidence: delta.confidence ?? current.confidence,
  summary: delta.note ? `${current.summary}\n\nCross-check: ${delta.note}` : current.summary,
  evidence: appendUnique(current.evidence, delta.evidence, (e) => `${e.source}|${e.reference}`, MAX_EVIDENCE),
  ruledOut: appendUnique(current.ruledOut, delta.ruledOut, (r) => r.hypothesis, MAX_LIST),
  openQuestions: appendUnique(current.openQuestions, delta.openQuestions, (q) => q, MAX_LIST),
});

export type InvestigationStatus = "pending" | "running" | "completed" | "failed";

/** One specialist investigating one repo, with `cwd` = that repo's local path. */
export class RepoInvestigation {
  private statusValue: InvestigationStatus = "pending";
  private sessionIdValue: string | null = null;
  private findingsValue: RepoFindings | null = null;
  private failureValue: string | null = null;
  private fixValue: RepoFix | null = null;

  constructor(
    readonly repoId: string,
    readonly specialist: SpecialistName,
    readonly focus: string,
    readonly cwd: string,
  ) {}

  /** Rebuilds a stored investigation (finished runs only). */
  static restore(params: {
    repoId: string;
    specialist: SpecialistName;
    focus: string;
    cwd: string;
    status: InvestigationStatus;
    sessionId: string | null;
    findings: RepoFindings | null;
    failure: string | null;
    fix: RepoFix | null;
  }): RepoInvestigation {
    const investigation = new RepoInvestigation(params.repoId, params.specialist, params.focus, params.cwd);
    investigation.statusValue = params.status;
    investigation.sessionIdValue = params.sessionId;
    investigation.findingsValue = params.findings;
    investigation.failureValue = params.failure;
    investigation.fixValue = params.fix;
    return investigation;
  }

  get status(): InvestigationStatus {
    return this.statusValue;
  }

  get sessionId(): string | null {
    return this.sessionIdValue;
  }

  get findings(): RepoFindings | null {
    return this.findingsValue;
  }

  get failure(): string | null {
    return this.failureValue;
  }

  /** The latest fix applied in this repo (a later "Fix it" replaces it). */
  get fix(): RepoFix | null {
    return this.fixValue;
  }

  start(): void {
    this.require("pending", "start");
    this.statusValue = "running";
  }

  attachSession(sessionId: string): void {
    this.sessionIdValue = sessionId;
  }

  complete(findings: RepoFindings): void {
    this.require("running", "complete");
    this.findingsValue = findings;
    this.statusValue = "completed";
  }

  /** Cross-check round: the same session returns updated findings. */
  revise(findings: RepoFindings): void {
    this.require("completed", "revise findings");
    this.findingsValue = findings;
  }

  /** Cross-check round: folds what changed into the findings; what the delta doesn't mention stays. */
  applyDelta(delta: FindingsDelta): RepoFindings {
    const current = this.findings;
    if (!current) throw new IllegalStateTransitionError(this.statusValue, "apply a cross-check");
    const merged = mergeFindingsDelta(current, delta);
    this.revise(merged);
    return merged;
  }

  /** The fix phase resumes this investigation's own session, so only a completed investigation can be fixed. */
  recordFix(fix: RepoFix): void {
    this.require("completed", "record a fix");
    this.fixValue = fix;
  }

  fail(reason: string): void {
    this.require("running", "fail");
    this.failureValue = reason;
    this.statusValue = "failed";
  }

  private require(expected: InvestigationStatus, action: string): void {
    if (this.statusValue !== expected) throw new IllegalStateTransitionError(this.statusValue, action);
  }
}
