import { TRIAGE_AGENT_NAME } from "./constants.js";
import type { RunEventDto } from "./schemas/events.js";

/**
 * "Who is working on what" in a run, from its event stream: one reducer for the chat's activity row (web) and the
 * Lead's status digest (server), so both read the same events the same way (DRY).
 */

type Input = Readonly<Record<string, unknown>>;

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

const CHROME = "mcp__claude-in-chrome__";

/** How each tool reads in the chat: a short name and what it's about (lookup map). */
const TOOLS: Readonly<
  Record<string, { readonly label: string; readonly target: (input: Input) => string | null }>
> = {
  Bash: { label: "Bash", target: (input) => str(input["command"]) },
  Read: { label: "Read", target: (input) => str(input["file_path"]) },
  Edit: { label: "Edit", target: (input) => str(input["file_path"]) },
  Write: { label: "Write", target: (input) => str(input["file_path"]) },
  Grep: { label: "Search", target: (input) => str(input["pattern"]) },
  Glob: { label: "Find files", target: (input) => str(input["pattern"]) },
  WebFetch: { label: "Fetch", target: (input) => str(input["url"]) },
  WebSearch: { label: "Web search", target: (input) => str(input["query"]) },
  [`${CHROME}navigate`]: { label: "Open page", target: (input) => str(input["url"]) },
  [`${CHROME}read_console_messages`]: {
    label: "Console",
    target: (input) => (input["onlyErrors"] === true ? "errors" : "messages"),
  },
  [`${CHROME}read_network_requests`]: {
    label: "Network",
    target: (input) => str(input["urlPattern"]) ?? "requests",
  },
  [`${CHROME}javascript_tool`]: { label: "Run in page", target: (input) => str(input["text"]) },
  [`${CHROME}get_page_text`]: { label: "Read page", target: () => "page text" },
  [`${CHROME}read_page`]: { label: "Read page", target: () => "page structure" },
  [`${CHROME}find`]: { label: "Find on page", target: (input) => str(input["query"]) },
  [`${CHROME}computer`]: { label: "Use page", target: (input) => str(input["action"]) },
  [`${CHROME}form_input`]: { label: "Fill field", target: (input) => str(input["ref"]) },
};

/** Tools that change files: a fix lane's edit count. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit"]);

/**
 * Plumbing, not work you need to follow: `StructuredOutput` returns a phase's schema-checked result (it shows as the
 * hand-off, the RCA card and the RCA tab); the rest load tools, manage browser tabs, or carry messages that already
 * show as chat bubbles and cards.
 */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "StructuredOutput",
  "ToolSearch",
  `${CHROME}tabs_context_mcp`,
  `${CHROME}tabs_create_mcp`,
  `${CHROME}tabs_close_mcp`,
  "mcp__dbg-bridge__ask_lead",
  "mcp__dbg-bridge__check_lead_messages",
  "mcp__dbg-bridge__rca_propose_revision",
]);

/** Unknown tools: their input without ids that mean nothing to you. */
const compactInput = (input: Input): string =>
  JSON.stringify(Object.fromEntries(Object.entries(input).filter(([key]) => key !== "tabId"))).slice(0, 140);

export const toolTarget = (toolName: string, input: Input): string =>
  TOOLS[toolName]?.target(input) ?? compactInput(input);

/** Short tool label: `Read`, `Open page`; unknown MCP tools by their last part (`…__memory_search` → `memory_search`). */
export const toolLabel = (toolName: string): string =>
  TOOLS[toolName]?.label ?? toolName.split("__").at(-1) ?? toolName;

/** Which family a tool belongs to, for the one-line summary of a burst ("Chrome ×7, Bash ×1"). */
export const toolFamily = (toolName: string): string =>
  toolName.startsWith(CHROME)
    ? "Chrome"
    : toolName.startsWith("mcp__dbg-data__")
      ? "Data"
      : toolLabel(toolName);

/** Lanes: the Lead's, or one per repo (its investigation, then its fix). */
export const LEAD_LANE = "lead";
/** A lane's activity label when it is blocked on your approval, so a waiting lane is never mistaken for a slow one. */
export const WAITING_FOR_APPROVAL = "Waiting for your approval";

type Phase = RunEventDto["phase"];

/** Phases whose events belong to one repo's specialist (its investigation, then its fix). */
const REPO_PHASES: ReadonlySet<Phase> = new Set(["repoInvestigation", "fix"]);

export const laneOf = (event: Pick<RunEventDto, "phase" | "repoId">): string =>
  REPO_PHASES.has(event.phase) && event.repoId ? event.repoId : LEAD_LANE;

/** Someone working right now: shown under the chat so a quiet stretch never looks stuck. */
export interface Activity {
  readonly lane: string;
  readonly agent: string;
  /** What they're doing, in a few words ("Running Bash", "Writing findings"). */
  readonly doing: string;
  /** When they started doing it: the row counts up from here. */
  readonly since: string;
  /** The Lead answering one of your messages (shown even after the run finished; it can be stopped). */
  readonly turn: boolean;
}

/** What a session is doing between tool calls, by phase (lookup map). */
const THINKING: Readonly<Record<Phase, string>> = {
  triage: "Triaging",
  repoInvestigation: "Investigating",
  rcaSynthesis: "Writing the RCA",
  fix: "Applying the fix",
  run: "Working",
};

/** The hidden `StructuredOutput` step: the phase's result being written. */
const WRITING: Readonly<Record<Phase, string>> = {
  triage: "Writing the plan",
  repoInvestigation: "Writing findings",
  rcaSynthesis: "Writing the RCA",
  fix: "Writing the fix report",
  run: "Writing the answer",
};

/** Statuses that start a new phase: whatever the Lead was doing before is over. */
const NEW_PHASE: ReadonlySet<string> = new Set(["repoInvestigation", "rcaSynthesis", "fixing"]);

/**
 * When a lane's work is over. A finished session alone isn't: its phase often resumes it at once (to correct its
 * output, or for the next step), and dropping the row in between made the chat jump.
 */
const ENDS_LANE: Readonly<Partial<Record<RunEventDto["type"], (event: RunEventDto) => boolean>>> = {
  investigationCompleted: () => true,
  investigationFailed: () => true,
  fixFinished: () => true,
  rcaReady: () => true,
  status: (event) => event.type === "status" && NEW_PHASE.has(event.status),
  agentMessage: (event) => event.type === "agentMessage" && event.from.role === "lead",
};
const ENDS_RUN: ReadonlySet<RunEventDto["type"]> = new Set(["runFailed"]);

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "stopped", "timedOut"]);

/** What a tool call means to you: the hidden `StructuredOutput` step is the phase's result being written. */
const toolActivity = (phase: Phase, toolName: string): string =>
  toolName === "StructuredOutput"
    ? WRITING[phase]
    : HIDDEN_TOOLS.has(toolName)
      ? THINKING[phase]
      : `Running ${toolLabel(toolName)}`;

/** Who is working in each lane, folded one event at a time (O(1) per event). */
export class ActivityReducer {
  private readonly specialists = new Map<string, string>();
  private readonly working = new Map<string, Activity>();
  /** What a lane was doing before it asked you, so an answered approval goes back to it. */
  private readonly beforeApproval = new Map<string, string>();
  /** Drafts and proposals wait for you without blocking anyone: they never mark a lane "waiting". */
  private readonly nonBlocking = new Set<string>();

  apply(event: RunEventDto): void {
    if ((event.type === "investigationStarted" || event.type === "fixStarted") && event.repoId)
      this.specialists.set(event.repoId, event.specialist);
    const lane = laneOf(event);
    if (ENDS_RUN.has(event.type) || (event.type === "status" && TERMINAL_STATUSES.has(event.status))) {
      this.working.clear();
      return;
    }
    if (event.type === "leadTurnStarted") {
      this.working.set(LEAD_LANE, {
        lane: LEAD_LANE,
        agent: TRIAGE_AGENT_NAME,
        doing: "Thinking",
        since: event.at,
        turn: true,
      });
      return;
    }
    if (event.type === "leadTurnEnded" || ENDS_LANE[event.type]?.(event)) {
      this.working.delete(lane);
      return;
    }
    const current = this.working.get(lane);
    if (event.type !== "sessionStarted" && !current) return;
    // While the Lead answers you, its session's own start doesn't relabel the answer "Triaging".
    const thinking = current?.turn ? "Thinking" : THINKING[event.phase];
    // undefined: this event doesn't change what the lane is doing.
    const doing: Partial<Record<RunEventDto["type"], () => string | undefined>> = {
      sessionStarted: () => thinking,
      agentText: () => thinking,
      toolResult: () => thinking,
      toolCall: () => (event.type === "toolCall" ? toolActivity(event.phase, event.toolName) : thinking),
      approvalRequested: () => {
        if (event.type !== "approvalRequested") return undefined;
        if ((event.kind ?? "tool") !== "tool") {
          this.nonBlocking.add(event.approvalId);
          return undefined;
        }
        this.beforeApproval.set(lane, current?.doing ?? thinking);
        return WAITING_FOR_APPROVAL;
      },
      approvalResolved: () =>
        event.type === "approvalResolved" && this.nonBlocking.has(event.approvalId)
          ? undefined
          : (this.beforeApproval.get(lane) ?? thinking),
    };
    const next = doing[event.type]?.();
    if (next === undefined) return;
    const agent = lane === LEAD_LANE ? TRIAGE_AGENT_NAME : (this.specialists.get(lane) ?? "dbg-debugger");
    // The timer counts from when the lane started doing this, not from its latest event.
    const since = current?.doing === next ? current.since : event.at;
    this.working.set(lane, { lane, agent, doing: next, since, turn: current?.turn ?? false });
  }

  /** The specialist working in a repo's lane, once it was handed one. */
  specialist(lane: string): string | null {
    return this.specialists.get(lane) ?? null;
  }

  activities(): Activity[] {
    return [...this.working.values()];
  }
}

/** Who is working in each lane now, from the event stream. O(n). */
export const currentActivity = (events: readonly { readonly event: RunEventDto }[]): Activity[] => {
  const reducer = new ActivityReducer();
  for (const { event } of events) reducer.apply(event);
  return reducer.activities();
};
