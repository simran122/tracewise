import type { Observer } from "../server/core/event-bus.js";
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
  RunTitled,
  RunStatusChanged,
  SessionCompleted,
  SessionStarted,
  ToolCallCompleted,
  ToolCallRequested,
  UsageLimitObserved,
} from "../server/domain/run/run-events.js";

const oneLine = (text: string, max = 160): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const percent = (value: number): string => `${Math.round(value * 100)}%`;

/** Visitor: one terminal line per event, prefixed by its lane (run / triage / repo id / rca). */
export class ConsoleTimeline implements RunEventVisitor<string | null>, Observer<RunEvent> {
  constructor(private readonly write: (line: string) => void) {}

  notify(event: RunEvent): void {
    const line = event.accept(this);
    if (line === null) return;
    const lane = event.source.repoId ?? event.source.phase;
    this.write(`${event.at.toISOString().slice(11, 19)} [${lane}] ${line}`);
  }

  visitRunStatusChanged(event: RunStatusChanged): string {
    return `● status → ${event.status}`;
  }

  visitSessionStarted(event: SessionStarted): string {
    return `session ${event.sessionId.slice(0, 8)} (${event.model}) in ${event.cwd}`;
  }

  visitAgentText(event: AgentText): string {
    return `💬 ${oneLine(event.text)}`;
  }

  visitToolCallRequested(event: ToolCallRequested): string {
    return `▸ ${event.toolName} ${oneLine(JSON.stringify(event.input), 120)}`;
  }

  visitToolCallCompleted(event: ToolCallCompleted): string | null {
    return event.isError ? `  ✗ ${oneLine(event.summary, 120)}` : null;
  }

  visitPermissionDenied(event: PermissionDenied): string {
    return `⛔ denied ${event.toolName}`;
  }

  visitUsageLimitObserved(event: UsageLimitObserved): string | null {
    if (!event.fiveHour) return null;
    return `usage 5h ${percent(event.fiveHour.utilization)}${event.sevenDay ? ` · 7d ${percent(event.sevenDay.utilization)}` : ""} (${event.status})`;
  }

  visitSessionCompleted(event: SessionCompleted): string {
    return `session done: ${event.numTurns} turns, ${Math.round(event.durationMs / 1000)}s${event.isError ? " (error)" : ""}`;
  }

  visitInvestigationStarted(event: InvestigationStarted): string {
    return `🔎 ${event.specialist} — ${oneLine(event.focus)}`;
  }

  visitInvestigationCompleted(event: InvestigationCompleted): string {
    return `✓ findings: ${oneLine(event.summary)}`;
  }

  visitInvestigationFailed(event: InvestigationFailed): string {
    return `✗ investigation failed: ${oneLine(event.reason)}`;
  }

  visitLeadTurnStarted(): null {
    return null;
  }

  visitLeadTurnEnded(event: LeadTurnEnded): string | null {
    return event.reason === "answered" ? null : `· the Lead's answer ${event.reason}`;
  }

  visitLikelyCauseFound(event: LikelyCauseFound): string {
    return `💡 likely cause (${event.cause.confidence}, verifying): ${oneLine(event.cause.statement)}`;
  }

  visitRcaReady(event: RcaReady): string {
    return `📄 RCA ready: ${event.report.title} (confidence ${event.report.confidence})`;
  }

  visitFixStarted(event: FixStarted): string {
    return `🔧 ${event.specialist} fixing ${event.repoId}`;
  }

  visitFixFinished(event: FixFinished): string {
    return `${event.outcome === "applied" ? "✓" : "•"} fix ${event.outcome} in ${event.repoId}: ${oneLine(event.summary)}`;
  }

  visitRunFailed(event: RunFailed): string {
    return `✗ run ended: ${oneLine(event.reason)}`;
  }

  visitRunTitled(event: RunTitled): string {
    return `· titled: ${oneLine(event.title)}`;
  }

  visitApprovalRequested(event: ApprovalRequested): string {
    return `⏸ needs approval: ${event.toolName} — ${oneLine(event.reason)}`;
  }

  visitApprovalResolved(event: ApprovalResolved): string {
    return `${event.decision === "approved" ? "✓" : "✗"} approval ${event.decision}${event.note ? `: ${oneLine(event.note)}` : ""}`;
  }

  visitAgentMessageSent(event: AgentMessageSent): string {
    const who = (p: AgentMessageSent["from"]): string =>
      p.role === "lead" ? "Lead" : `${p.agent}${p.repoId ? `@${p.repoId}` : ""}`;
    return `✉ ${who(event.from)} → ${who(event.to)}: ${oneLine(event.text)}`;
  }

  visitSandboxChoiceRequested(event: SandboxChoiceRequested): string {
    return `? sandbox: ${event.recommended ? "on" : "off"} recommended — ${oneLine(event.reason)}`;
  }

  visitSandboxChosen(event: SandboxChosen): string {
    return `✓ sandbox ${event.enabled ? "on" : "off"} (${event.via})`;
  }

  visitSourceCheckRequested(event: SourceCheckRequested): string {
    return `? can't reach: ${event.sources.map((s) => `${s.name} (${s.code ?? s.state})`).join(", ")}`;
  }

  visitSourceCheckAnswered(event: SourceCheckAnswered): string {
    return event.unavailable.length === 0
      ? "✓ every data source reachable"
      : `→ continuing without ${event.unavailable.join(", ")} (${event.outcome})`;
  }

  visitJiraActionFinished(event: JiraActionFinished): string {
    const detail = event.detail ? `: ${oneLine(event.detail)}` : "";
    return `${event.outcome === "sent" ? "✓ sent to Jira" : "✗ Jira update failed"} (${event.issueKey})${detail}`;
  }

  visitLeadNoteUndelivered(event: LeadNoteUndelivered): string {
    return `✉ unread by ${event.repoId}: ${oneLine(event.message)}`;
  }
}
