import { type ConfidenceLevel, TRIAGE_AGENT_NAME } from "../../../shared/constants.js";
import type { RcaReport } from "../../../shared/schemas/rca.js";
import type { RcaVerdictState } from "../../shared/lib/status.js";
import { verdictState } from "./rca-view.js";
import type { FixOutcome } from "../../../shared/schemas/fix.js";
import type { SourceCheckOutcome, SourceHealth } from "../../../shared/schemas/source-health.js";
import type {
  APPROVAL_KINDS,
  ApprovalDecisionDto,
  RunEventDto,
  StoredRunEvent,
  TextDraft,
} from "../../../shared/schemas/events.js";
import {
  type Activity,
  HIDDEN_TOOLS,
  LEAD_LANE,
  laneOf,
  toolFamily,
  toolTarget,
} from "../../../shared/run-activity.js";

export {
  type Activity,
  LEAD_LANE,
  WAITING_FOR_APPROVAL,
  currentActivity,
  toolFamily,
  toolLabel,
  toolTarget,
} from "../../../shared/run-activity.js";

export type ApprovalKindDto = (typeof APPROVAL_KINDS)[number];

/** How an approved Jira update went, from its `jiraActionFinished` event. */
export interface JiraSendOutcome {
  readonly outcome: "sent" | "failed";
  readonly detail: string | null;
}

/** One row of the Conversation tab, derived from the run's event stream. */
export type ChatItemBody =
  | {
      readonly kind: "message";
      readonly id: string;
      readonly agent: string;
      readonly mine: boolean;
      readonly text: string;
      readonly at: string;
      readonly toAgent: string | null;
    }
  | {
      readonly kind: "steps";
      readonly id: string;
      readonly agent: string;
      readonly steps: readonly ToolStep[];
    }
  | {
      readonly kind: "handoff";
      readonly id: string;
      readonly purpose: HandoffPurpose;
      readonly agents: readonly HandoffAgent[];
    }
  | {
      readonly kind: "approval";
      readonly id: string;
      readonly agent: string;
      readonly approvalId: string;
      readonly toolName: string;
      readonly input: Readonly<Record<string, unknown>>;
      readonly reason: string;
      readonly decision: ApprovalDecisionDto | "pending";
      readonly note: string | null;
      /** A tool call, or a Jira draft (PLAN §9.3). */
      readonly approvalKind: ApprovalKindDto;
      /** Jira drafts: the latest send's outcome, once there is one. */
      readonly jiraSend: JiraSendOutcome | null;
    }
  | {
      readonly kind: "sandbox";
      readonly id: string;
      readonly preselected: boolean;
      readonly recommended: boolean;
      readonly reason: string;
      readonly chosen: boolean | null;
    }
  | {
      /** "Can't reach: …" before triage: Retry or Continue without. */
      readonly kind: "sources";
      readonly id: string;
      readonly sources: readonly SourceHealth[];
      /** Auto mode: when the run goes on without them by itself. */
      readonly autoContinueAt: string | null;
      /** How it ended; null while it waits for you. */
      readonly outcome: SourceCheckOutcome | null;
    }
  | {
      readonly kind: "rca";
      readonly id: string;
      readonly title: string;
      readonly severity: RcaReport["impact"]["severity"];
      readonly confidence: RcaReport["confidence"];
      readonly verdict: RcaVerdictState;
      /** It replaced the earlier RCA: you approved the Lead's correction from chat. */
      readonly updated: boolean;
    }
  | {
      readonly kind: "finding";
      readonly id: string;
      readonly agent: string;
      readonly stage: FindingStage;
      readonly statement: string;
      readonly location: string | null;
      readonly confidence: ConfidenceLevel;
    }
  | ({ readonly kind: "activity"; readonly id: string } & Omit<Activity, "lane">)
  | { readonly kind: "notice"; readonly id: string; readonly tone: NoticeTone; readonly text: string };

/**
 * err: something failed · neutral: the run paused or stopped · run: an answer to you (e.g. /status) ·
 * ok / warn: a fix landed / landed with something still failing.
 */
export type NoticeTone = "err" | "neutral" | "run" | "ok" | "warn";

/** How a repo's finished fix shows in the chat (lookup map). */
const FIX_NOTICE: Readonly<Record<FixOutcome, { readonly tone: NoticeTone; readonly verb: string }>> = {
  applied: { tone: "ok", verb: "Fixed" },
  partial: { tone: "warn", verb: "Partly fixed" },
  failed: { tone: "err", verb: "Couldn't fix" },
  notNeeded: { tone: "neutral", verb: "No change needed in" },
};

/** A line the page adds to the chat itself (command answers, failed actions), placed where it happened. */
export interface LocalNote {
  readonly id: string;
  /** How many conversation items existed when it was added; it shows right after them. */
  readonly after: number;
  readonly tone: NoticeTone;
  readonly text: string;
}

/** Every lane (hand-offs, the RCA, run-level notices); the Lead's and the repos' lanes come from run-activity. */
export const EVERY_LANE = "*";

export type ChatItem = ChatItemBody & { readonly lane: string };

export type StepStatus = "running" | "ok" | "error" | "denied";

export interface ToolStep {
  readonly id: string;
  readonly toolName: string;
  readonly target: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly status: StepStatus;
  readonly result: string | null;
  /** Approved without asking because the run is in Auto mode (shown on the step, not as a card). */
  readonly autoApproved: boolean;
}

/**
 * An answer before the RCA: triage's likely cause (being verified), or what a specialist concluded in its repo — the
 * root cause it found there, or that it found nothing wrong.
 */
export type FindingStage = "likely" | "found" | "clear";

/** Why the Lead hands repos to their specialists: the first look, the cross-check round, or the fix. */
export type HandoffPurpose = "investigate" | "crossCheck" | "fix";

export interface HandoffAgent {
  readonly agent: string;
  readonly repoId: string;
  readonly focus: string;
}

interface Builder {
  readonly items: ChatItem[];
  /** repoId → specialist working there. */
  readonly specialists: Map<string, string>;
  /** toolUseId → [item index, step index]. */
  readonly steps: Map<string, readonly [number, number]>;
  readonly approvals: Map<string, number>;
  /** Approvals Auto mode decided: they show as a mark on their tool step instead of a card. */
  readonly autoApproved: ReadonlySet<string>;
  /** Repos whose investigation finished once: a second hand-off to them is the cross-check round. */
  readonly investigated: Set<string>;
  /** Index of the open sandbox question, if any. */
  sandboxAt: number | null;
  /** Index of the "Can't reach" question, if any: a retry that still fails updates it in place. */
  sourcesAt: number | null;
}

const push = (b: Builder, lane: string, item: ChatItemBody): void => {
  b.items.push({ ...item, lane });
};

const speaker = (b: Builder, event: RunEventDto): string => {
  const lane = laneOf(event);
  return lane === LEAD_LANE ? TRIAGE_AGENT_NAME : (b.specialists.get(lane) ?? "dbg-debugger");
};

const replace = (b: Builder, index: number, item: ChatItem): void => {
  b.items[index] = item;
};

type Handler<K extends RunEventDto["type"]> = (
  b: Builder,
  event: Extract<RunEventDto, { type: K }>,
  seq: number,
) => void;
type Handlers = { readonly [K in RunEventDto["type"]]?: Handler<K> };

/** Event type → how it shows up in the chat. Types without a handler (usage, session bookkeeping) are not shown. */
const HANDLERS: Handlers = {
  agentText: (b, event, seq) => {
    push(b, laneOf(event), {
      kind: "message",
      id: `m${seq}`,
      agent: speaker(b, event),
      mine: false,
      text: event.text,
      at: event.at,
      toAgent: null,
    });
  },
  agentMessage: (b, event, seq) => {
    const mine = event.from.role === "user";
    push(b, event.from.repoId ?? event.to.repoId ?? LEAD_LANE, {
      kind: "message",
      id: `m${seq}`,
      agent: event.from.role === "lead" ? TRIAGE_AGENT_NAME : event.from.agent,
      mine,
      text: event.text,
      at: event.at,
      toAgent:
        mine || event.to.role === "user"
          ? null
          : event.to.role === "lead"
            ? TRIAGE_AGENT_NAME
            : event.to.agent,
    });
  },
  toolCall: (b, event, seq) => {
    if (HIDDEN_TOOLS.has(event.toolName)) return;
    const agent = speaker(b, event);
    const step: ToolStep = {
      id: event.toolUseId,
      toolName: event.toolName,
      target: toolTarget(event.toolName, event.input),
      input: event.input,
      status: "running",
      result: null,
      autoApproved: false,
    };
    const last = b.items.at(-1);
    if (last?.kind === "steps" && last.agent === agent) {
      b.steps.set(event.toolUseId, [b.items.length - 1, last.steps.length]);
      replace(b, b.items.length - 1, { ...last, steps: [...last.steps, step] });
      return;
    }
    b.steps.set(event.toolUseId, [b.items.length, 0]);
    push(b, laneOf(event), { kind: "steps", id: `s${seq}`, agent, steps: [step] });
  },
  toolResult: (b, event) => {
    updateStep(b, event.toolUseId, { status: event.isError ? "error" : "ok", result: event.summary });
  },
  permissionDenied: (b, event) => {
    updateStep(b, event.toolUseId, { status: "denied", result: "Denied by the permission chain" });
  },
  investigationStarted: (b, event, seq) => {
    if (!event.repoId) return;
    b.specialists.set(event.repoId, event.specialist);
    handOff(b, seq, b.investigated.has(event.repoId) ? "crossCheck" : "investigate", {
      agent: event.specialist,
      repoId: event.repoId,
      focus: event.focus,
    });
  },
  investigationCompleted: (b, event, seq) => {
    if (!event.repoId) return;
    b.investigated.add(event.repoId);
    // Events stored before conclusions were recorded have no `confidence`: nothing to show.
    if (event.confidence === undefined || event.rootCause === undefined) return;
    push(b, event.repoId, {
      kind: "finding",
      id: `f${seq}`,
      agent: speaker(b, event),
      stage: event.rootCause ? "found" : "clear",
      statement: event.rootCause?.mechanism ?? `Nothing wrong found in ${event.repoId}.`,
      location: event.rootCause?.location ?? null,
      confidence: event.confidence,
    });
  },
  likelyCause: (b, event, seq) => {
    push(b, LEAD_LANE, {
      kind: "finding",
      id: `f${seq}`,
      agent: TRIAGE_AGENT_NAME,
      stage: "likely",
      statement: event.cause.statement,
      location: event.cause.location,
      confidence: event.cause.confidence,
    });
  },
  fixStarted: (b, event, seq) => {
    if (!event.repoId) return;
    b.specialists.set(event.repoId, event.specialist);
    handOff(b, seq, "fix", {
      agent: event.specialist,
      repoId: event.repoId,
      focus: "Apply the fix and run the repo's checks",
    });
  },
  fixFinished: (b, event, seq) => {
    // One line: the fix report (what changed, checks, rollback) lives in the RCA and Changes tabs.
    const { tone, verb } = FIX_NOTICE[event.outcome];
    const files = event.filesChanged === 1 ? "1 file" : `${String(event.filesChanged)} files`;
    push(b, event.repoId ?? LEAD_LANE, {
      kind: "notice",
      id: `n${seq}`,
      tone,
      text: `${verb} ${event.repoId ?? "the repo"} (${files}). Details in Changes.`,
    });
  },
  investigationFailed: (b, event, seq) => {
    push(b, event.repoId ?? LEAD_LANE, {
      kind: "notice",
      id: `n${seq}`,
      tone: "err",
      text: `${event.repoId ?? "Investigation"} failed: ${event.reason}`,
    });
  },
  approvalRequested: (b, event, seq) => {
    const step = event.toolUseId ? b.steps.get(event.toolUseId) : undefined;
    if (b.autoApproved.has(event.approvalId) && event.toolUseId && step) {
      updateStep(b, event.toolUseId, { autoApproved: true });
      return;
    }
    b.approvals.set(event.approvalId, b.items.length);
    push(b, laneOf(event), {
      kind: "approval",
      id: `a${seq}`,
      agent: speaker(b, event),
      approvalId: event.approvalId,
      toolName: event.toolName,
      input: event.input,
      reason: event.reason,
      decision: "pending",
      note: null,
      approvalKind: event.kind ?? "tool",
      jiraSend: null,
    });
  },
  approvalResolved: (b, event) => {
    const index = b.approvals.get(event.approvalId);
    const item = index === undefined ? undefined : b.items[index];
    if (index === undefined || item?.kind !== "approval") return;
    replace(b, index, { ...item, decision: event.decision, note: event.note });
  },
  jiraActionFinished: (b, event) => {
    const index = b.approvals.get(event.approvalId);
    const item = index === undefined ? undefined : b.items[index];
    if (index === undefined || item?.kind !== "approval") return;
    replace(b, index, { ...item, jiraSend: { outcome: event.outcome, detail: event.detail } });
  },
  sandboxChoiceRequested: (b, event, seq) => {
    b.sandboxAt = b.items.length;
    push(b, LEAD_LANE, {
      kind: "sandbox",
      id: `q${seq}`,
      preselected: event.preselected,
      recommended: event.recommended,
      reason: event.reason,
      chosen: null,
    });
  },
  sandboxChosen: (b, event) => {
    const item = b.sandboxAt === null ? undefined : b.items[b.sandboxAt];
    if (b.sandboxAt === null || item?.kind !== "sandbox") return;
    replace(b, b.sandboxAt, { ...item, chosen: event.enabled });
  },
  sourceCheckRequested: (b, event, seq) => {
    const item = b.sourcesAt === null ? undefined : b.items[b.sourcesAt];
    const card: ChatItemBody = {
      kind: "sources",
      id: item?.id ?? `c${seq}`,
      sources: event.sources,
      autoContinueAt: event.autoContinueAt,
      outcome: null,
    };
    if (b.sourcesAt !== null && item?.kind === "sources") {
      replace(b, b.sourcesAt, { ...card, lane: item.lane });
      return;
    }
    b.sourcesAt = b.items.length;
    push(b, LEAD_LANE, card);
  },
  sourceCheckAnswered: (b, event) => {
    const item = b.sourcesAt === null ? undefined : b.items[b.sourcesAt];
    if (b.sourcesAt === null || item?.kind !== "sources") return;
    replace(b, b.sourcesAt, { ...item, outcome: event.outcome });
  },
  rcaReady: (b, event, seq) => {
    push(b, EVERY_LANE, {
      kind: "rca",
      id: `r${seq}`,
      title: event.report.title,
      severity: event.report.impact.severity,
      confidence: event.report.confidence,
      verdict: verdictState(event.report),
      updated: event.report.revisedFromChat !== undefined,
    });
  },
  leadNoteUndelivered: (b, event, seq) => {
    push(b, event.repoId ?? LEAD_LANE, {
      kind: "notice",
      id: `n${seq}`,
      tone: "neutral",
      text: `${event.repoId ?? "An agent"} never read the Lead's note: ${event.message}`,
    });
  },
  runFailed: (b, event, seq) => {
    push(b, EVERY_LANE, { kind: "notice", id: `n${seq}`, tone: "err", text: `Run failed: ${event.reason}` });
  },
  status: (b, event, seq) => {
    if (event.status === "stopped")
      push(b, EVERY_LANE, { kind: "notice", id: `n${seq}`, tone: "neutral", text: "You stopped this run." });
  },
};

/** Consecutive hand-offs for the same purpose share one row. */
const handOff = (b: Builder, seq: number, purpose: HandoffPurpose, agent: HandoffAgent): void => {
  const last = b.items.at(-1);
  if (last?.kind === "handoff" && last.purpose === purpose)
    replace(b, b.items.length - 1, { ...last, agents: [...last.agents, agent] });
  else push(b, EVERY_LANE, { kind: "handoff", id: `h${seq}`, purpose, agents: [agent] });
};

const updateStep = (
  b: Builder,
  toolUseId: string,
  patch: Partial<Pick<ToolStep, "status" | "result" | "autoApproved">>,
): void => {
  const at = b.steps.get(toolUseId);
  if (!at) return;
  const [itemIndex, stepIndex] = at;
  const item = b.items[itemIndex];
  if (item?.kind !== "steps") return;
  replace(b, itemIndex, {
    ...item,
    steps: item.steps.map((step, i) => (i === stepIndex ? { ...step, ...patch } : step)),
  });
};

const dispatch = (b: Builder, event: RunEventDto, seq: number): void => {
  // The mapped type pairs each type with its handler; TypeScript can't correlate the union, hence the widening.
  const handler = HANDLERS[event.type] as Handler<RunEventDto["type"]> | undefined;
  handler?.(b, event, seq);
};

/** Conversation items with your local notes merged in at the points they were added. O(items + notes). */
export const withNotes = (items: readonly ChatItem[], notes: readonly LocalNote[]): ChatItem[] => {
  const byPosition = Map.groupBy(notes, (note) => Math.min(note.after, items.length));
  const merged: ChatItem[] = [];
  for (let i = 0; i <= items.length; i++) {
    for (const note of byPosition.get(i) ?? []) {
      merged.push({ kind: "notice", id: note.id, tone: note.tone, text: note.text, lane: EVERY_LANE });
    }
    const item = items[i];
    if (item) merged.push(item);
  }
  return merged;
};

/** O(n) over the events; items are new objects, so React can compare by identity. */
/** The problem you reported when you started the run: the conversation opens with it, as your first message. */
export interface RunOpening {
  readonly problem: string;
  readonly at: string;
}

export const buildConversation = (events: readonly StoredRunEvent[], opening?: RunOpening): ChatItem[] => {
  const builder: Builder = {
    items: opening
      ? [
          {
            kind: "message",
            id: "problem",
            lane: EVERY_LANE,
            agent: "you",
            mine: true,
            text: opening.problem,
            at: opening.at,
            toAgent: null,
          },
        ]
      : [],
    specialists: new Map(),
    steps: new Map(),
    approvals: new Map(),
    autoApproved: new Set(
      events.flatMap(({ event }) =>
        event.type === "approvalResolved" && event.via === "auto" ? [event.approvalId] : [],
      ),
    ),
    investigated: new Set(),
    sandboxAt: null,
    sourcesAt: null,
  };
  for (const { seq, event } of events) dispatch(builder, event, seq);
  return builder.items;
};

/** "Chrome ×7, Bash ×1": the families in a burst of tool calls, most used first. O(steps). */
export const toolSummary = (steps: readonly ToolStep[]): string => {
  const counts = new Map<string, number>();
  for (const step of steps)
    counts.set(toolFamily(step.toolName), (counts.get(toolFamily(step.toolName)) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([family, count]) => (count === 1 ? family : `${family} ×${String(count)}`))
    .join(", ");
};

/**
 * Messages still being written, as chat bubbles at the end of their lane (like Claude Code streaming its answer).
 * The speaker comes from who is working in that lane; the stored message replaces the bubble when it's done.
 */
export const draftItems = (drafts: readonly TextDraft[], activity: readonly Activity[]): ChatItem[] => {
  const agents = new Map(activity.map((entry) => [entry.lane, entry.agent]));
  return drafts.map((draft) => {
    const lane = laneOf(draft);
    return {
      kind: "message",
      id: `draft-${lane}`,
      lane,
      agent: agents.get(lane) ?? TRIAGE_AGENT_NAME,
      mine: false,
      text: `${draft.text}▍`,
      at: new Date().toISOString(),
      toAgent: null,
    };
  });
};
