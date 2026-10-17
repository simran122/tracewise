import type { SpecialistName } from "../../../shared/constants.js";
import type { RepoFix } from "../../../shared/schemas/fix.js";
import type { RepoFindings } from "../../../shared/schemas/rca.js";
import { IllegalStateTransitionError } from "../../core/errors.js";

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
