import type { RunMode } from "../../shared/constants.js";
import type { RunEventDto, RunStatusDto } from "../../shared/schemas/events.js";
import type { RcaReport } from "../../shared/schemas/rca.js";
import {
  ActivityReducer,
  EDIT_TOOLS,
  HIDDEN_TOOLS,
  LEAD_LANE,
  laneOf,
  toolLabel,
  toolTarget,
} from "../../shared/run-activity.js";
import { utcClock } from "../../shared/text.js";
import type { Observer } from "../core/event-bus.js";
import type { Clock } from "../core/system.js";
import { Redactor } from "../data/redactor.js";
import type { RunEvent } from "../domain/run/run-events.js";
import { TimelineDtoVisitor } from "../reporting/timeline-dto-visitor.js";

/** The last tool calls kept per lane, and how long each target may be. */
const RECENT_TOOLS = 5;
const TARGET_CHARS = 60;
/** The digest stays small: it goes into every Lead prompt (PLAN §8a-bis). */
export const DIGEST_MAX_CHARS = 1500;

type LanePhase = "investigation" | "fix";

/** One agent's lane as the Lead sees it: metadata only, never tool output or the agent's prose. */
export interface LaneStatus {
  readonly repoId: string;
  readonly agent: string;
  readonly phase: LanePhase;
  readonly working: boolean;
  /** "Running Bash", "Writing findings", "Waiting for your approval". */
  readonly doing: string | null;
  /** When it started what it's doing (or this phase, when it's done). */
  readonly since: string;
  readonly sessionId: string | null;
  readonly tools: number;
  readonly edits: number;
  /** The last tool calls: name → short redacted target. */
  readonly recent: readonly string[];
  readonly pendingApprovals: number;
  readonly autoApproved: number;
  /** How its latest step ended, once it has. */
  readonly outcome: string | null;
}

interface MutableLane {
  repoId: string;
  agent: string;
  phase: LanePhase;
  working: boolean;
  since: string;
  sessionId: string | null;
  tools: number;
  edits: number;
  recent: string[];
  readonly pending: Set<string>;
  autoApproved: number;
  outcome: string | null;
}

interface RunActivity {
  readonly reducer: ActivityReducer;
  readonly lanes: Map<string, MutableLane>;
  /** The run's last working phase (an approval wait or a pause keeps it). */
  phase: string | null;
}

/** Statuses that are a phase of work, as the digest names them. */
const WORK_PHASES: Readonly<Partial<Record<RunStatusDto, string>>> = {
  triage: "triage",
  repoInvestigation: "investigation",
  rcaSynthesis: "writing the RCA",
  fixing: "fix",
};

const TERMINAL: ReadonlySet<RunStatusDto> = new Set(["succeeded", "failed", "stopped", "timedOut"]);

/** Credential shapes only (no run secrets here): tool targets are commands and paths the agent typed. */
const scrub = new Redactor([]);
const shortTarget = (toolName: string, input: Readonly<Record<string, unknown>>): string => {
  const target = scrub.redact(toolTarget(toolName, input)).replace(/\s+/g, " ").trim();
  return target.length > TARGET_CHARS ? `${target.slice(0, TARGET_CHARS - 1)}…` : target;
};

const confidenceNote = (event: Extract<RunEventDto, { type: "investigationCompleted" }>): string =>
  event.confidence ? ` (${event.confidence})` : "";

type LaneHandler<K extends RunEventDto["type"]> = (
  lane: MutableLane | undefined,
  event: Extract<RunEventDto, { type: K }>,
  state: RunActivity,
) => void;
type LaneHandlers = { readonly [K in RunEventDto["type"]]?: LaneHandler<K> };

const startLane = (state: RunActivity, repoId: string, agent: string, phase: LanePhase, at: string): void => {
  const lane = state.lanes.get(repoId);
  // A new phase counts its own tools; a cross-check continues the investigation's.
  const kept = lane?.phase === phase ? lane : null;
  state.lanes.set(repoId, {
    repoId,
    agent,
    phase,
    working: true,
    since: at,
    sessionId: lane?.sessionId ?? null,
    tools: kept?.tools ?? 0,
    edits: kept?.edits ?? 0,
    recent: kept?.recent ?? [],
    pending: lane?.pending ?? new Set(),
    autoApproved: kept?.autoApproved ?? 0,
    outcome: kept?.outcome ?? null,
  });
};

const endLane = (lane: MutableLane | undefined, at: string, outcome: string): void => {
  if (!lane) return;
  lane.working = false;
  lane.since = at;
  lane.outcome = outcome;
};

/** Event type → what it changes in a lane (lookup map). Events not listed don't change the digest. */
const LANE_EVENTS: LaneHandlers = {
  investigationStarted: (_lane, event, state) => {
    if (event.repoId) startLane(state, event.repoId, event.specialist, "investigation", event.at);
  },
  fixStarted: (_lane, event, state) => {
    if (event.repoId) startLane(state, event.repoId, event.specialist, "fix", event.at);
  },
  sessionStarted: (lane, event) => {
    if (lane) lane.sessionId = event.sessionId;
  },
  toolCall: (lane, event) => {
    if (!lane || HIDDEN_TOOLS.has(event.toolName)) return;
    lane.tools += 1;
    if (EDIT_TOOLS.has(event.toolName)) lane.edits += 1;
    lane.recent = [
      ...lane.recent,
      `${toolLabel(event.toolName)} ${shortTarget(event.toolName, event.input)}`.trim(),
    ].slice(-RECENT_TOOLS);
  },
  approvalRequested: (lane, event) => {
    if (lane && (event.kind ?? "tool") === "tool") lane.pending.add(event.approvalId);
  },
  approvalResolved: (_lane, event, state) => {
    // Auto mode resolves at once; the lane is the one that asked.
    for (const lane of state.lanes.values()) {
      if (!lane.pending.delete(event.approvalId)) continue;
      if (event.via === "auto") lane.autoApproved += 1;
    }
  },
  investigationCompleted: (lane, event) => {
    endLane(
      lane,
      event.at,
      event.rootCause
        ? `root-cause candidate ${event.rootCause.location ? `at ${event.rootCause.location}` : "outside the code"}${confidenceNote(event)}`
        : `nothing wrong found${confidenceNote(event)}`,
    );
  },
  investigationFailed: (lane, event) => {
    endLane(lane, event.at, `failed: ${event.reason.slice(0, 100)}`);
  },
  fixFinished: (lane, event) => {
    endLane(lane, event.at, `fix ${event.outcome}, ${String(event.filesChanged)} files changed`);
  },
};

const dispatch = (state: RunActivity, event: RunEventDto): void => {
  // The mapped type pairs each type with its handler; TypeScript can't correlate the union, hence the widening.
  const handler = LANE_EVENTS[event.type] as LaneHandler<RunEventDto["type"]> | undefined;
  const lane = laneOf(event);
  handler?.(lane === LEAD_LANE ? undefined : state.lanes.get(lane), event, state);
};

/**
 * Observer on the run's event bus (PLAN §8a-bis, Lead visibility): who is working on what in each lane of a live run,
 * for the Lead's status digest. Metadata only: tool names and short redacted targets, counts, outcomes; never tool
 * output or agent prose. Cleared when the run ends.
 */
export class RunActivityTracker implements Observer<RunEvent> {
  private readonly runs = new Map<string, RunActivity>();

  notify(event: RunEvent): void {
    const dto = TimelineDtoVisitor.toDto(event);
    let state = this.runs.get(dto.runId);
    if (!state) {
      // Only a run going live is tracked (a start, or Fix it): a finished run's chat and approvals aren't lanes.
      if (dto.type !== "status" || TERMINAL.has(dto.status)) return;
      state = { reducer: new ActivityReducer(), lanes: new Map(), phase: null };
      this.runs.set(dto.runId, state);
    }
    state.reducer.apply(dto);
    if (dto.type === "status") state.phase = WORK_PHASES[dto.status] ?? state.phase;
    dispatch(state, dto);
  }

  /** The run's lanes, working ones first. Empty once the run ended. */
  lanes(runId: string): LaneStatus[] {
    const state = this.runs.get(runId);
    if (!state) return [];
    const doing = new Map(state.reducer.activities().map((activity) => [activity.lane, activity]));
    return [...state.lanes.values()]
      .map((lane) => ({
        repoId: lane.repoId,
        agent: lane.agent,
        phase: lane.phase,
        working: lane.working,
        doing: lane.working ? (doing.get(lane.repoId)?.doing ?? null) : null,
        since: lane.working ? (doing.get(lane.repoId)?.since ?? lane.since) : lane.since,
        sessionId: lane.sessionId,
        tools: lane.tools,
        edits: lane.edits,
        recent: [...lane.recent],
        pendingApprovals: lane.pending.size,
        autoApproved: lane.autoApproved,
        outcome: lane.outcome,
      }))
      .sort((a, b) => Number(b.working) - Number(a.working));
  }

  /** Repos whose agent is working now: the only ones a Lead note can still reach. */
  runningLanes(runId: string): string[] {
    return this.lanes(runId).flatMap((lane) => (lane.working ? [lane.repoId] : []));
  }

  phase(runId: string): string | null {
    return this.runs.get(runId)?.phase ?? null;
  }

  forget(runId: string): void {
    this.runs.delete(runId);
  }
}

/** Unread Lead notes per lane (the Lead's inbox to its agents). */
export interface UnreadNotes {
  unread(runId: string, repoId: string): number;
}

/** What the digest needs from a run. */
export interface DigestRun {
  readonly id: string;
  readonly status: RunStatusDto;
  readonly request: { readonly mode: RunMode; readonly sandbox: boolean };
  readonly rca: Pick<RcaReport, "title" | "fix"> | null;
}

const MODE_LINE: Readonly<Record<RunMode, string>> = {
  manual: "Manual (each action that needs approval asks the user)",
  auto: "Auto (approvals are granted automatically, except the hard blocks and production app calls)",
};

const minutesSince = (iso: string, now: Date): string =>
  `${String(Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000)))} min`;

/** Detail levels, most to least, tried until the digest fits its cap. */
type Detail = 2 | 1 | 0;

/**
 * The Lead's live view of its run (PLAN §8a-bis), fenced as `<run_status>`: mode, status and phase, the fix's state
 * per lane, and each agent's current step, tools, approvals, outcome and unread notes. Structured metadata only, at
 * most ~1500 characters. It goes into the Lead's prompts only, never a specialist's, cross-check's or fix's.
 */
export class RunStatusDigest {
  constructor(
    private readonly tracker: Pick<RunActivityTracker, "lanes" | "phase" | "runningLanes">,
    private readonly notes: UnreadNotes,
    private readonly clock: Clock,
  ) {}

  /** Agents working now: the only ones a Lead note can reach, or the Lead can stop. */
  runningLanes(runId: string): string[] {
    return this.tracker.runningLanes(runId);
  }

  render(run: DigestRun): string {
    const lanes = this.tracker.lanes(run.id);
    for (const detail of [2, 1, 0] as const) {
      const text = this.compose(run, lanes, detail);
      if (text.length <= DIGEST_MAX_CHARS) return text;
    }
    const text = this.compose(run, lanes, 0);
    return `${text.slice(0, DIGEST_MAX_CHARS - 16)}…\n</run_status>`;
  }

  /** One line: where the fix stands, from the lanes while it runs (not the RCA, which still says "proposed"). */
  fixState(run: DigestRun, lanes: readonly LaneStatus[] = this.tracker.lanes(run.id)): string {
    const fixing = lanes.filter((lane) => lane.phase === "fix" && lane.working);
    if (fixing.length > 0) {
      const auto = run.request.mode === "auto" ? "auto-approved" : "each edit asks the user";
      return fixing
        .map(
          (lane) =>
            `fixing ${lane.repoId} since ${utcClock(lane.since)}, ${String(lane.edits)} edits, ${auto}`,
        )
        .join("; ");
    }
    const fix = run.rca?.fix;
    if (!fix) return "no RCA yet";
    return fix.status === "applied" || fix.status === "partial"
      ? `${fix.status} in ${[...new Set(fix.changes.map((change) => change.repoId))].join(", ") || "the repos"} (the code was changed)`
      : `${fix.status}, not applied (no code was changed)`;
  }

  private compose(run: DigestRun, lanes: readonly LaneStatus[], detail: Detail): string {
    const now = this.clock.now();
    const phase = this.tracker.phase(run.id);
    const lines = [
      `mode: ${MODE_LINE[run.request.mode]} · sandbox ${run.request.sandbox ? "on" : "off"}`,
      `status: ${run.status}${phase && WORK_PHASES[run.status] !== phase ? ` · phase: ${phase}` : ""}`,
      run.rca ? `rca: "${run.rca.title}"` : "rca: not written yet",
      `fix: ${this.fixState(run, lanes)}`,
      lanes.length === 0
        ? "agents: none working"
        : `agents:\n${lanes.map((lane) => this.laneLine(run.id, lane, now, detail)).join("\n")}`,
    ];
    return `<run_status>\n${lines.join("\n")}\n</run_status>`;
  }

  private laneLine(runId: string, lane: LaneStatus, now: Date, detail: Detail): string {
    const unread = this.notes.unread(runId, lane.repoId);
    const parts = [
      `- ${lane.repoId} · ${lane.agent} · ${lane.phase}`,
      lane.working
        ? `working: ${lane.doing ?? "starting"} since ${utcClock(lane.since)} (${minutesSince(lane.since, now)})`
        : `done at ${utcClock(lane.since)}`,
      `${String(lane.tools)} tools${lane.phase === "fix" ? `, ${String(lane.edits)} edits` : ""}`,
      detail >= 2 && lane.recent.length > 0 ? `last: ${lane.recent.join(" | ")}` : "",
      detail >= 1 && (lane.pendingApprovals > 0 || lane.autoApproved > 0)
        ? `approvals: ${String(lane.pendingApprovals)} waiting, ${String(lane.autoApproved)} auto-approved`
        : "",
      unread > 0 ? `unread notes: ${String(unread)}` : "",
      lane.outcome ? `outcome: ${lane.outcome}` : "",
      detail >= 1 && lane.sessionId ? `session ${lane.sessionId.slice(0, 8)}` : "",
    ];
    return parts.filter(Boolean).join(" · ");
  }
}
