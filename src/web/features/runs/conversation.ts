import { TRIAGE_AGENT_NAME } from "../../../shared/constants.js";
import type { FixOutcome } from "../../../shared/schemas/fix.js";
import type { ApprovalDecisionDto, RunEventDto, StoredRunEvent } from "../../../shared/schemas/events.js";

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
  | { readonly kind: "handoff"; readonly id: string; readonly agents: readonly HandoffAgent[] }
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
    }
  | {
      readonly kind: "sandbox";
      readonly id: string;
      readonly preselected: boolean;
      readonly recommended: boolean;
      readonly reason: string;
      readonly chosen: boolean | null;
    }
  | { readonly kind: "rca"; readonly id: string; readonly title: string }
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

/** Lanes: the Lead's, one per repo investigation, or every lane (hand-offs, the RCA, run-level notices). */
export const LEAD_LANE = "lead";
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
}

export interface HandoffAgent {
  readonly agent: string;
  readonly repoId: string;
  readonly focus: string;
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** What a tool call is about, in one line (lookup map; unknown tools fall back to compact JSON). */
const TARGETS: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => string | null>> = {
  Bash: (input) => str(input["command"]),
  Read: (input) => str(input["file_path"]),
  Edit: (input) => str(input["file_path"]),
  Write: (input) => str(input["file_path"]),
  Grep: (input) => str(input["pattern"]),
  Glob: (input) => str(input["pattern"]),
  WebFetch: (input) => str(input["url"]),
  WebSearch: (input) => str(input["query"]),
};

/**
 * The CLI's own plumbing, not work you need to follow: `StructuredOutput` is how a phase returns its schema-checked
 * result (triage plan, findings, RCA), which already shows as the hand-off, the RCA card and the RCA tab.
 */
const HIDDEN_TOOLS: ReadonlySet<string> = new Set(["StructuredOutput"]);

export const toolTarget = (toolName: string, input: Readonly<Record<string, unknown>>): string =>
  TARGETS[toolName]?.(input) ?? JSON.stringify(input).slice(0, 140);

/** Short tool label: `mcp__dbg-lead__ask_lead` → `ask_lead`. */
export const toolLabel = (toolName: string): string => toolName.split("__").at(-1) ?? toolName;

interface Builder {
  readonly items: ChatItem[];
  /** repoId → specialist working there. */
  readonly specialists: Map<string, string>;
  /** toolUseId → [item index, step index]. */
  readonly steps: Map<string, readonly [number, number]>;
  readonly approvals: Map<string, number>;
  /** Index of the open sandbox question, if any. */
  sandboxAt: number | null;
}

/** Phases whose events belong to one repo's specialist (its investigation, then its fix). */
const REPO_PHASES: ReadonlySet<RunEventDto["phase"]> = new Set(["repoInvestigation", "fix"]);

const laneOf = (event: RunEventDto): string =>
  REPO_PHASES.has(event.phase) && event.repoId ? event.repoId : LEAD_LANE;

const push = (b: Builder, lane: string, item: ChatItemBody): void => {
  b.items.push({ ...item, lane });
};

const speaker = (b: Builder, event: RunEventDto): string =>
  REPO_PHASES.has(event.phase) && event.repoId
    ? (b.specialists.get(event.repoId) ?? "dbg-debugger")
    : TRIAGE_AGENT_NAME;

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
    const agent: HandoffAgent = { agent: event.specialist, repoId: event.repoId, focus: event.focus };
    const last = b.items.at(-1);
    if (last?.kind === "handoff")
      replace(b, b.items.length - 1, { ...last, agents: [...last.agents, agent] });
    else push(b, EVERY_LANE, { kind: "handoff", id: `h${seq}`, agents: [agent] });
  },
  fixStarted: (b, event, seq) => {
    if (!event.repoId) return;
    b.specialists.set(event.repoId, event.specialist);
    const agent: HandoffAgent = {
      agent: event.specialist,
      repoId: event.repoId,
      focus: "Apply the fix and run the repo's checks",
    };
    const last = b.items.at(-1);
    if (last?.kind === "handoff")
      replace(b, b.items.length - 1, { ...last, agents: [...last.agents, agent] });
    else push(b, EVERY_LANE, { kind: "handoff", id: `h${seq}`, agents: [agent] });
  },
  fixFinished: (b, event, seq) => {
    const { tone, verb } = FIX_NOTICE[event.outcome];
    const files = event.filesChanged === 1 ? "1 file" : `${String(event.filesChanged)} files`;
    push(b, event.repoId ?? LEAD_LANE, {
      kind: "notice",
      id: `n${seq}`,
      tone,
      text: `${verb} ${event.repoId ?? "the repo"} (${files}): ${event.summary}`,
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
    });
  },
  approvalResolved: (b, event) => {
    const index = b.approvals.get(event.approvalId);
    const item = index === undefined ? undefined : b.items[index];
    if (index === undefined || item?.kind !== "approval") return;
    replace(b, index, { ...item, decision: event.decision, note: event.note });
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
  rcaReady: (b, event, seq) => {
    push(b, EVERY_LANE, {
      kind: "rca",
      id: `r${seq}`,
      title: event.report.title,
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

const updateStep = (b: Builder, toolUseId: string, patch: Pick<ToolStep, "status" | "result">): void => {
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
export const buildConversation = (events: readonly StoredRunEvent[]): ChatItem[] => {
  const builder: Builder = {
    items: [],
    specialists: new Map(),
    steps: new Map(),
    approvals: new Map(),
    sandboxAt: null,
  };
  for (const { seq, event } of events) dispatch(builder, event, seq);
  return builder.items;
};
