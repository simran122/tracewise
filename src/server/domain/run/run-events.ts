import type { RunPhase, SpecialistName } from "../../../shared/constants.js";
import type { FixOutcome } from "../../../shared/schemas/fix.js";
import type { ConfidenceLevel } from "../../../shared/constants.js";
import type { CodeLocation, LikelyCause, RcaReport } from "../../../shared/schemas/rca.js";
import type { RunStatus } from "./run-state.js";
import type { ApprovalKind, DecisionChannel } from "../approval/approval.js";
import type { LeadTurnEnd } from "../../../shared/schemas/events.js";
import type { SourceCheckOutcome, SourceHealth } from "../../../shared/schemas/source-health.js";

/** Which lane of the run produced an event: the run itself, a phase, or a repo investigation. */
export interface EventSource {
  readonly phase: RunPhase | "run";
  readonly repoId?: string;
}

export interface RunEventVisitor<TResult> {
  visitRunStatusChanged(event: RunStatusChanged): TResult;
  visitSessionStarted(event: SessionStarted): TResult;
  visitAgentText(event: AgentText): TResult;
  visitToolCallRequested(event: ToolCallRequested): TResult;
  visitToolCallCompleted(event: ToolCallCompleted): TResult;
  visitPermissionDenied(event: PermissionDenied): TResult;
  visitUsageLimitObserved(event: UsageLimitObserved): TResult;
  visitSessionCompleted(event: SessionCompleted): TResult;
  visitInvestigationStarted(event: InvestigationStarted): TResult;
  visitInvestigationCompleted(event: InvestigationCompleted): TResult;
  visitInvestigationFailed(event: InvestigationFailed): TResult;
  visitRcaReady(event: RcaReady): TResult;
  visitLikelyCauseFound(event: LikelyCauseFound): TResult;
  visitLeadTurnStarted(event: LeadTurnStarted): TResult;
  visitLeadTurnEnded(event: LeadTurnEnded): TResult;
  visitFixStarted(event: FixStarted): TResult;
  visitFixFinished(event: FixFinished): TResult;
  visitRunFailed(event: RunFailed): TResult;
  visitRunTitled(event: RunTitled): TResult;
  visitApprovalRequested(event: ApprovalRequested): TResult;
  visitApprovalResolved(event: ApprovalResolved): TResult;
  visitAgentMessageSent(event: AgentMessageSent): TResult;
  visitSandboxChoiceRequested(event: SandboxChoiceRequested): TResult;
  visitSandboxChosen(event: SandboxChosen): TResult;
  visitSourceCheckRequested(event: SourceCheckRequested): TResult;
  visitSourceCheckAnswered(event: SourceCheckAnswered): TResult;
  visitJiraActionFinished(event: JiraActionFinished): TResult;
  visitLeadNoteUndelivered(event: LeadNoteUndelivered): TResult;
}

/** Visitor pattern: every renderer (CLI, timeline DTO, Slack, Jira) implements {@link RunEventVisitor}. */
export abstract class RunEvent {
  constructor(
    readonly runId: string,
    readonly at: Date,
    readonly source: EventSource,
  ) {}

  abstract accept<TResult>(visitor: RunEventVisitor<TResult>): TResult;
}

export class RunStatusChanged extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly status: RunStatus,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitRunStatusChanged(this);
  }
}

export class SessionStarted extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly sessionId: string,
    readonly model: string,
    readonly cwd: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitSessionStarted(this);
  }
}

export class AgentText extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly text: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitAgentText(this);
  }
}

export class ToolCallRequested extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly toolUseId: string,
    readonly toolName: string,
    readonly input: Readonly<Record<string, unknown>>,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitToolCallRequested(this);
  }
}

export class ToolCallCompleted extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly toolUseId: string,
    readonly isError: boolean,
    readonly summary: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitToolCallCompleted(this);
  }
}

export class PermissionDenied extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly toolName: string,
    readonly toolUseId: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitPermissionDenied(this);
  }
}

export interface UsageWindow {
  readonly utilization: number;
  readonly resetsAt: Date;
}

export class UsageLimitObserved extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly status: string,
    readonly resetsAt: Date | null,
    readonly fiveHour: UsageWindow | null,
    readonly sevenDay: UsageWindow | null,
  ) {
    super(runId, at, source);
  }

  get isRejected(): boolean {
    return this.status === "rejected";
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitUsageLimitObserved(this);
  }
}

export class SessionCompleted extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly sessionId: string,
    readonly numTurns: number,
    readonly isError: boolean,
    readonly durationMs: number,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitSessionCompleted(this);
  }
}

export class InvestigationStarted extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly repoId: string,
    readonly specialist: SpecialistName,
    readonly focus: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitInvestigationStarted(this);
  }
}

/** What a specialist concluded in its repository: the root cause it found there (or none), and how sure it is. */
export interface Conclusion {
  readonly rootCause: CodeLocation | null;
  readonly confidence: ConfidenceLevel;
}

export class InvestigationCompleted extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly repoId: string,
    readonly summary: string,
    readonly conclusion: Conclusion,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitInvestigationCompleted(this);
  }
}

export class InvestigationFailed extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly repoId: string,
    readonly reason: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitInvestigationFailed(this);
  }
}

/** The Lead starts answering one of your messages. */
export class LeadTurnStarted extends RunEvent {
  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitLeadTurnStarted(this);
  }
}

/** The Lead's answer to your message is over: answered, stopped by you, failed, or cut off by an app restart. */
export class LeadTurnEnded extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly reason: LeadTurnEnd,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitLeadTurnEnded(this);
  }
}

/** Triage's best guess at the root cause: shown to you at once, while the specialists verify it. */
export class LikelyCauseFound extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly cause: LikelyCause,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitLikelyCauseFound(this);
  }
}

export class RcaReady extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly report: RcaReport,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitRcaReady(this);
  }
}

/** A repo's specialist starts applying the RCA's fix (PLAN §10d). */
export class FixStarted extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly repoId: string,
    readonly specialist: SpecialistName,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitFixStarted(this);
  }
}

/** One repo's fix is done; `summary` is the agent's, or why it failed. */
export class FixFinished extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly repoId: string,
    readonly outcome: FixOutcome,
    readonly summary: string,
    readonly filesChanged: number,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitFixFinished(this);
  }
}

/** Claude gave the run a short title (P4d); lists show it until the RCA's title replaces it. */
export class RunTitled extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly title: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitRunTitled(this);
  }
}

export class RunFailed extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly reason: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitRunFailed(this);
  }
}

export class ApprovalRequested extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly approvalId: string,
    readonly toolName: string,
    readonly input: Readonly<Record<string, unknown>>,
    readonly reason: string,
    readonly toolUseId: string | null,
    /** A tool call, or a Jira draft (PLAN §9.3): a draft never pauses the run. */
    readonly kind: ApprovalKind,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitApprovalRequested(this);
  }
}

export type ApprovalOutcome = "approved" | "denied" | "expired";

export class ApprovalResolved extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly approvalId: string,
    readonly decision: ApprovalOutcome,
    readonly note: string | null,
    readonly via: DecisionChannel,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitApprovalResolved(this);
  }
}

/** A participant in a run's hub-and-spoke conversation (PLAN §8a-bis). */
export interface Participant {
  readonly role: "lead" | "specialist" | "user";
  readonly agent: string;
  readonly repoId: string | null;
}

/** Lead ↔ agent message. Agents never message each other; every message has the Lead on one side. */
export class AgentMessageSent extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly from: Participant,
    readonly to: Participant,
    readonly text: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitAgentMessageSent(this);
  }
}

/** The Lead asks "Run with Claude Code's sandbox?" before triage (PLAN §14). */
export class SandboxChoiceRequested extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    /** Your last answer for this project (or the Settings default). */
    readonly preselected: boolean,
    readonly recommended: boolean,
    readonly reason: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitSandboxChoiceRequested(this);
  }
}

export type SandboxChoiceChannel = "dashboard" | "slack";

export class SandboxChosen extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly enabled: boolean,
    readonly via: SandboxChoiceChannel,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitSandboxChosen(this);
  }
}

/** "Can't reach: …" before triage: Retry or Continue without (PLAN §8a pre-flight). */
export class SourceCheckRequested extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    /** The unreachable sources. */
    readonly sources: readonly SourceHealth[],
    /** Auto mode: when the run goes on without them by itself; null in Manual. */
    readonly autoContinueAt: Date | null,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitSourceCheckRequested(this);
  }
}

export class SourceCheckAnswered extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly outcome: SourceCheckOutcome,
    /** Ids of the sources the run goes on without. */
    readonly unavailable: readonly string[],
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitSourceCheckAnswered(this);
  }
}

export type JiraActionOutcome = "sent" | "failed";

/** An approved Jira action was sent (or failed, with why): PLAN §9.3. */
export class JiraActionFinished extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly approvalId: string,
    readonly issueKey: string,
    readonly outcome: JiraActionOutcome,
    /** What happened: the failure's reason, or a note such as "Already In Review". */
    readonly detail: string | null,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitJiraActionFinished(this);
  }
}

/** A Lead note its agent never read (the lane ended first, or the run ended): said once instead of vanishing. */
export class LeadNoteUndelivered extends RunEvent {
  constructor(
    runId: string,
    at: Date,
    source: EventSource,
    readonly repoId: string,
    readonly message: string,
  ) {
    super(runId, at, source);
  }

  accept<TResult>(visitor: RunEventVisitor<TResult>): TResult {
    return visitor.visitLeadNoteUndelivered(this);
  }
}
