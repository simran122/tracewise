import type { RunEventDto } from "../../shared/schemas/events.js";
import type {
  AgentMessageSent,
  SandboxChoiceRequested,
  SourceCheckAnswered,
  SourceCheckRequested,
  SandboxChosen,
  AgentText,
  ApprovalRequested,
  ApprovalResolved,
  JiraActionFinished,
  LeadNoteUndelivered,
  InvestigationCompleted,
  InvestigationFailed,
  InvestigationStarted,
  PermissionDenied,
  RcaReady,
  RunEvent,
  RunEventVisitor,
  FixFinished,
  FixStarted,
  RunFailed,
  LikelyCauseFound,
  LeadTurnEnded,
  LeadTurnStarted,
  RunTitled,
  RunStatusChanged,
  SessionCompleted,
  SessionStarted,
  ToolCallCompleted,
  ToolCallRequested,
  UsageLimitObserved,
  UsageWindow,
} from "../domain/run/run-events.js";

const windowDto = (window: UsageWindow | null): { utilization: number; resetsAt: string } | null =>
  window ? { utilization: window.utilization, resetsAt: window.resetsAt.toISOString() } : null;

/** Visitor: domain event → wire DTO (SQLite rows, SSE frames). The only place events are serialised. */
export class TimelineDtoVisitor implements RunEventVisitor<RunEventDto> {
  static toDto(event: RunEvent): RunEventDto {
    return event.accept(new TimelineDtoVisitor());
  }

  private base(event: RunEvent): { runId: string; at: string; phase: RunEventDto["phase"]; repoId?: string } {
    return {
      runId: event.runId,
      at: event.at.toISOString(),
      phase: event.source.phase,
      ...(event.source.repoId === undefined ? {} : { repoId: event.source.repoId }),
    };
  }

  visitRunStatusChanged(event: RunStatusChanged): RunEventDto {
    return { ...this.base(event), type: "status", status: event.status };
  }

  visitSessionStarted(event: SessionStarted): RunEventDto {
    return {
      ...this.base(event),
      type: "sessionStarted",
      sessionId: event.sessionId,
      model: event.model,
      cwd: event.cwd,
    };
  }

  visitAgentText(event: AgentText): RunEventDto {
    return { ...this.base(event), type: "agentText", text: event.text };
  }

  visitToolCallRequested(event: ToolCallRequested): RunEventDto {
    return {
      ...this.base(event),
      type: "toolCall",
      toolUseId: event.toolUseId,
      toolName: event.toolName,
      input: { ...event.input },
    };
  }

  visitToolCallCompleted(event: ToolCallCompleted): RunEventDto {
    return {
      ...this.base(event),
      type: "toolResult",
      toolUseId: event.toolUseId,
      isError: event.isError,
      summary: event.summary,
    };
  }

  visitPermissionDenied(event: PermissionDenied): RunEventDto {
    return {
      ...this.base(event),
      type: "permissionDenied",
      toolName: event.toolName,
      toolUseId: event.toolUseId,
    };
  }

  visitUsageLimitObserved(event: UsageLimitObserved): RunEventDto {
    return {
      ...this.base(event),
      type: "usage",
      status: event.status,
      resetsAt: event.resetsAt?.toISOString() ?? null,
      fiveHour: windowDto(event.fiveHour),
      sevenDay: windowDto(event.sevenDay),
    };
  }

  visitSessionCompleted(event: SessionCompleted): RunEventDto {
    return {
      ...this.base(event),
      type: "sessionCompleted",
      sessionId: event.sessionId,
      numTurns: event.numTurns,
      isError: event.isError,
      durationMs: event.durationMs,
    };
  }

  visitInvestigationStarted(event: InvestigationStarted): RunEventDto {
    return {
      ...this.base(event),
      type: "investigationStarted",
      specialist: event.specialist,
      focus: event.focus,
    };
  }

  visitInvestigationCompleted(event: InvestigationCompleted): RunEventDto {
    return {
      ...this.base(event),
      type: "investigationCompleted",
      summary: event.summary,
      rootCause: event.conclusion.rootCause,
      confidence: event.conclusion.confidence,
    };
  }

  visitLeadTurnStarted(event: LeadTurnStarted): RunEventDto {
    return { ...this.base(event), type: "leadTurnStarted" };
  }

  visitLeadTurnEnded(event: LeadTurnEnded): RunEventDto {
    return { ...this.base(event), type: "leadTurnEnded", reason: event.reason };
  }

  visitLikelyCauseFound(event: LikelyCauseFound): RunEventDto {
    return { ...this.base(event), type: "likelyCause", cause: event.cause };
  }

  visitInvestigationFailed(event: InvestigationFailed): RunEventDto {
    return { ...this.base(event), type: "investigationFailed", reason: event.reason };
  }

  visitRcaReady(event: RcaReady): RunEventDto {
    return { ...this.base(event), type: "rcaReady", report: event.report };
  }

  visitFixStarted(event: FixStarted): RunEventDto {
    return { ...this.base(event), type: "fixStarted", specialist: event.specialist };
  }

  visitFixFinished(event: FixFinished): RunEventDto {
    return {
      ...this.base(event),
      type: "fixFinished",
      outcome: event.outcome,
      summary: event.summary,
      filesChanged: event.filesChanged,
    };
  }

  visitRunFailed(event: RunFailed): RunEventDto {
    return { ...this.base(event), type: "runFailed", reason: event.reason };
  }

  visitRunTitled(event: RunTitled): RunEventDto {
    return { ...this.base(event), type: "titled", title: event.title };
  }

  visitApprovalRequested(event: ApprovalRequested): RunEventDto {
    return {
      ...this.base(event),
      type: "approvalRequested",
      approvalId: event.approvalId,
      toolName: event.toolName,
      input: { ...event.input },
      reason: event.reason,
      toolUseId: event.toolUseId,
      kind: event.kind,
    };
  }

  visitApprovalResolved(event: ApprovalResolved): RunEventDto {
    return {
      ...this.base(event),
      type: "approvalResolved",
      approvalId: event.approvalId,
      decision: event.decision,
      note: event.note,
      via: event.via,
    };
  }

  visitJiraActionFinished(event: JiraActionFinished): RunEventDto {
    return {
      ...this.base(event),
      type: "jiraActionFinished",
      approvalId: event.approvalId,
      issueKey: event.issueKey,
      outcome: event.outcome,
      detail: event.detail,
    };
  }

  visitLeadNoteUndelivered(event: LeadNoteUndelivered): RunEventDto {
    return { ...this.base(event), type: "leadNoteUndelivered", message: event.message };
  }

  visitAgentMessageSent(event: AgentMessageSent): RunEventDto {
    return {
      ...this.base(event),
      type: "agentMessage",
      from: { ...event.from },
      to: { ...event.to },
      text: event.text,
    };
  }

  visitSandboxChoiceRequested(event: SandboxChoiceRequested): RunEventDto {
    return {
      ...this.base(event),
      type: "sandboxChoiceRequested",
      preselected: event.preselected,
      recommended: event.recommended,
      reason: event.reason,
    };
  }

  visitSandboxChosen(event: SandboxChosen): RunEventDto {
    return { ...this.base(event), type: "sandboxChosen", enabled: event.enabled, via: event.via };
  }

  visitSourceCheckRequested(event: SourceCheckRequested): RunEventDto {
    return {
      ...this.base(event),
      type: "sourceCheckRequested",
      sources: event.sources.map((source) => ({ ...source })),
      autoContinueAt: event.autoContinueAt?.toISOString() ?? null,
    };
  }

  visitSourceCheckAnswered(event: SourceCheckAnswered): RunEventDto {
    return {
      ...this.base(event),
      type: "sourceCheckAnswered",
      outcome: event.outcome,
      unavailable: [...event.unavailable],
    };
  }
}
