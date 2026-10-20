import type { RunMode } from "../../../shared/constants.js";
import type { RunBriefDto } from "../../../shared/schemas/brief.js";
import type { RcaReport, TriagePlan } from "../../../shared/schemas/rca.js";
import { NotFoundError, ValidationError } from "../../core/errors.js";
import type { RepoInvestigation } from "./repo-investigation.js";
import { RunBrief } from "./run-brief.js";
import type { RunRequest } from "./run-request.js";
import {
  FailedState,
  QueuedState,
  type RunState,
  type RunStatus,
  StoppedState,
  SucceededState,
  TimedOutState,
} from "./run-state.js";

export type FinishedStatus = "succeeded" | "failed" | "stopped" | "timedOut";

/** Everything needed to bring a finished run back into memory (e.g. to chat with its Lead). */
export interface FinishedRunSnapshot {
  readonly id: string;
  readonly request: RunRequest;
  readonly createdAt: Date;
  readonly status: RunStatus;
  readonly triage: TriagePlan | null;
  readonly triageSessionId: string | null;
  /** Your chat with the Lead after the run: its own compact session (not the investigation's). */
  readonly chatSessionId: string | null;
  readonly brief: RunBriefDto | null;
  readonly rca: RcaReport | null;
  readonly failure: string | null;
  readonly investigations: readonly RepoInvestigation[];
}

const FINISHED_STATES: Readonly<Record<FinishedStatus, () => RunState>> = {
  succeeded: () => new SucceededState(),
  failed: () => new FailedState(),
  stopped: () => new StoppedState(),
  timedOut: () => new TimedOutState(),
};

const isFinished = (status: RunStatus): status is FinishedStatus => status in FINISHED_STATES;

/** Aggregate root for one RCA run. Lifecycle rules live in the {@link RunState} classes. */
export class Run {
  private state: RunState = new QueuedState();
  private readonly investigationsByRepo = new Map<string, RepoInvestigation>();
  private triagePlanValue: TriagePlan | null = null;
  private triageSessionIdValue: string | null = null;
  private chatSessionIdValue: string | null = null;
  private rcaValue: RcaReport | null = null;
  private briefValue: RunBrief | null = null;
  private failureValue: string | null = null;
  private readonly skillsUsedValue = new Set<string>();

  private requestValue: RunRequest;

  constructor(
    readonly id: string,
    request: RunRequest,
    readonly createdAt: Date,
  ) {
    this.requestValue = request;
  }

  get request(): RunRequest {
    return this.requestValue;
  }

  /** Rebuilds a finished run from storage. Live runs can't be restored: an interrupted run can't continue. */
  static restore(snapshot: FinishedRunSnapshot): Run {
    if (!isFinished(snapshot.status)) {
      throw new ValidationError(
        `Only finished runs can be reopened; run ${snapshot.id} is ${snapshot.status}`,
      );
    }
    const run = new Run(snapshot.id, snapshot.request, snapshot.createdAt);
    run.state = FINISHED_STATES[snapshot.status]();
    run.triagePlanValue = snapshot.triage;
    run.triageSessionIdValue = snapshot.triageSessionId;
    run.chatSessionIdValue = snapshot.chatSessionId;
    run.briefValue = snapshot.brief ? RunBrief.restore(snapshot.brief) : null;
    run.rcaValue = snapshot.rca;
    run.failureValue = snapshot.failure;
    for (const investigation of snapshot.investigations)
      run.investigationsByRepo.set(investigation.repoId, investigation);
    return run;
  }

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

  get chatSessionId(): string | null {
    return this.chatSessionIdValue;
  }

  /** Your chat with the Lead after the run continues in this session. */
  recordChatSession(sessionId: string): void {
    this.chatSessionIdValue = sessionId;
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

  requestSandboxChoice(): void {
    this.state = this.state.requestSandboxChoice();
  }

  requestSourceCheck(): void {
    this.state = this.state.requestSourceCheck();
  }

  /** The only change a request allows after creation: your answer to the sandbox question, before triage starts. */
  chooseSandbox(enabled: boolean): void {
    if (this.status !== "awaitingSandboxChoice") {
      throw new ValidationError(`Run ${this.id} isn't waiting for a sandbox choice (it is ${this.status})`);
    }
    this.requestValue = { ...this.requestValue, sandbox: enabled, askSandbox: false };
  }

  /** Manual ↔ Auto, any time (`/mode`): the next permission prompt follows it. */
  changeMode(mode: RunMode): void {
    this.requestValue = { ...this.requestValue, mode };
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

  /** Skills agents used in this run (from their `Skill` tool calls), for the RCA's "Related". Not persisted. */
  recordSkillUse(skill: string): void {
    this.skillsUsedValue.add(skill);
  }

  get skillsUsed(): readonly string[] {
    return [...this.skillsUsedValue];
  }

  /** "Fix it" on a finished run whose RCA proposes changes. */
  beginFix(): void {
    if (!this.rcaValue) throw new ValidationError(`Run ${this.id} has no RCA to fix from`);
    this.state = this.state.beginFix();
  }

  /** The fix phase is over; `rca` carries the merged fix reports. */
  finishFix(rca: RcaReport): void {
    this.state = this.state.finishFix();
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
