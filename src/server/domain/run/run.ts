import type { RcaReport, TriagePlan } from "../../../shared/schemas/rca.js";
import { NotFoundError } from "../../core/errors.js";
import type { RepoInvestigation } from "./repo-investigation.js";
import type { RunBrief } from "./run-brief.js";
import type { RunRequest } from "./run-request.js";
import { QueuedState, type RunState, type RunStatus } from "./run-state.js";

/** Aggregate root for one RCA run. Lifecycle rules live in the {@link RunState} classes. */
export class Run {
  private state: RunState = new QueuedState();
  private readonly investigationsByRepo = new Map<string, RepoInvestigation>();
  private triagePlanValue: TriagePlan | null = null;
  private triageSessionIdValue: string | null = null;
  private rcaValue: RcaReport | null = null;
  private briefValue: RunBrief | null = null;
  private failureValue: string | null = null;

  constructor(
    readonly id: string,
    readonly request: RunRequest,
    readonly createdAt: Date,
  ) {}

  get status(): RunStatus {
    return this.state.status;
  }

  get isTerminal(): boolean {
    return this.state.isTerminal;
  }

  get triagePlan(): TriagePlan | null {
    return this.triagePlanValue;
  }

  get triageSessionId(): string | null {
    return this.triageSessionIdValue;
  }

  /** The Lead's curated shared context (PLAN §8a-bis). */
  get brief(): RunBrief | null {
    return this.briefValue;
  }

  setBrief(brief: RunBrief): void {
    this.briefValue = brief;
  }

  get rca(): RcaReport | null {
    return this.rcaValue;
  }

  get failure(): string | null {
    return this.failureValue;
  }

  get investigations(): readonly RepoInvestigation[] {
    return [...this.investigationsByRepo.values()];
  }

  investigation(repoId: string): RepoInvestigation {
    const investigation = this.investigationsByRepo.get(repoId);
    if (!investigation) throw new NotFoundError(`Run ${this.id} has no investigation for repo "${repoId}"`);
    return investigation;
  }

  startTriage(): void {
    this.state = this.state.startTriage();
  }

  recordTriage(plan: TriagePlan, sessionId: string): void {
    this.triagePlanValue = plan;
    this.triageSessionIdValue = sessionId;
  }

  /** The Lead's session continues across questions; Claude Code may report a new id after a resume. */
  updateLeadSession(sessionId: string): void {
    this.triageSessionIdValue = sessionId;
  }

  beginInvestigation(investigations: readonly RepoInvestigation[]): void {
    this.state = this.state.beginInvestigation();
    for (const investigation of investigations)
      this.investigationsByRepo.set(investigation.repoId, investigation);
  }

  beginSynthesis(): void {
    this.state = this.state.beginSynthesis();
  }

  succeed(rca: RcaReport): void {
    this.state = this.state.succeed();
    this.rcaValue = rca;
  }

  fail(reason: string): void {
    this.state = this.state.fail();
    this.failureValue = reason;
  }

  stop(): void {
    this.state = this.state.stop();
  }

  timeOut(): void {
    this.state = this.state.timeOut();
  }

  pauseForUsageLimit(): void {
    this.state = this.state.pauseForUsageLimit();
  }

  awaitApproval(): void {
    this.state = this.state.awaitApproval();
  }

  awaitUserReply(): void {
    this.state = this.state.awaitUserReply();
  }

  resume(): void {
    this.state = this.state.resume();
  }
}
