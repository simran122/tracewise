import { describe, expect, it } from "vitest";
import type { RunEventDto, StoredRunEvent } from "../../../shared/schemas/events.js";
import {
  EVERY_LANE,
  buildConversation,
  currentActivity,
  toolSummary,
  toolTarget,
  withNotes,
} from "./conversation.js";

const AT = "2026-10-16T10:00:00.000Z";
/** Omit distributed over the union, so each event type keeps its own fields. */
type EventInput = RunEventDto extends infer E
  ? E extends RunEventDto
    ? Omit<E, "runId" | "at">
    : never
  : never;

let seq = 0;
const ev = (event: EventInput): StoredRunEvent => {
  seq += 1;
  return { seq, event: { runId: "run-1", at: AT, ...event } };
};

describe("buildConversation", () => {
  it("attributes text to the Lead in triage and to the repo's specialist during investigation", () => {
    const items = buildConversation([
      ev({ type: "agentText", phase: "triage", text: "Looking at the cart" }),
      ev({
        type: "investigationStarted",
        phase: "repoInvestigation",
        repoId: "shop-api",
        specialist: "dbg-api-debugger",
        focus: "quote endpoint",
      }),
      ev({
        type: "investigationStarted",
        phase: "repoInvestigation",
        repoId: "shop-web",
        specialist: "dbg-frontend-debugger",
        focus: "cart page",
      }),
      ev({ type: "agentText", phase: "repoInvestigation", repoId: "shop-api", text: "price is null" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["message", "handoff", "message"]);
    expect(items[0]).toMatchObject({ agent: "dbg-triage", mine: false });
    expect(items[1]).toMatchObject({ agents: [{ repoId: "shop-api" }, { repoId: "shop-web" }] });
    expect(items[2]).toMatchObject({ agent: "dbg-api-debugger", text: "price is null" });
  });

  it("groups consecutive tool calls per agent and applies their results", () => {
    const items = buildConversation([
      ev({
        type: "toolCall",
        phase: "triage",
        toolUseId: "t1",
        toolName: "Read",
        input: { file_path: "src/cart.ts" },
      }),
      ev({
        type: "toolCall",
        phase: "triage",
        toolUseId: "t2",
        toolName: "Bash",
        input: { command: "git log -5" },
      }),
      ev({ type: "toolResult", phase: "triage", toolUseId: "t1", isError: false, summary: "120 lines" }),
      ev({ type: "permissionDenied", phase: "triage", toolUseId: "t2", toolName: "Bash" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "steps",
      steps: [
        { target: "src/cart.ts", status: "ok", result: "120 lines" },
        { target: "git log -5", status: "denied" },
      ],
    });
  });

  it("hides the CLI's StructuredOutput plumbing; the RCA shows as a compact card", () => {
    const items = buildConversation([
      ev({
        type: "toolCall",
        phase: "rcaSynthesis",
        toolUseId: "so",
        toolName: "StructuredOutput",
        input: { title: "x" },
      }),
      ev({ type: "toolResult", phase: "rcaSynthesis", toolUseId: "so", isError: false, summary: "ok" }),
    ]);
    expect(items).toEqual([]);
  });

  it("shows approvals as pending until resolved, and your messages as yours", () => {
    const items = buildConversation([
      ev({
        type: "approvalRequested",
        phase: "triage",
        approvalId: "a1",
        toolName: "Bash",
        input: { command: "node repro.js" },
        reason: "Runs code",
      }),
      ev({
        type: "approvalResolved",
        phase: "triage",
        approvalId: "a1",
        decision: "denied",
        note: "not now",
      }),
      ev({
        type: "agentMessage",
        phase: "run",
        from: { role: "user", agent: "you", repoId: null },
        to: { role: "lead", agent: "dbg-triage", repoId: null },
        text: "Why null?",
      }),
    ]);
    expect(items[0]).toMatchObject({ kind: "approval", decision: "denied", note: "not now" });
    expect(items[1]).toMatchObject({ kind: "message", mine: true, toAgent: null });
  });

  it("shows the sandbox question until answered, and tags items with their lane", () => {
    const items = buildConversation([
      ev({
        type: "sandboxChoiceRequested",
        phase: "run",
        preselected: true,
        recommended: false,
        reason: "local",
      }),
      ev({ type: "sandboxChosen", phase: "run", enabled: false, via: "dashboard" }),
      ev({
        type: "investigationStarted",
        phase: "repoInvestigation",
        repoId: "shop-api",
        specialist: "dbg-api-debugger",
        focus: "quote",
      }),
      ev({ type: "agentText", phase: "repoInvestigation", repoId: "shop-api", text: "looking" }),
      ev({ type: "agentText", phase: "triage", text: "planning" }),
    ]);
    expect(items[0]).toMatchObject({ kind: "sandbox", preselected: true, chosen: false, lane: "lead" });
    expect(items.map((item) => item.lane)).toEqual(["lead", "*", "shop-api", "lead"]);
  });
});

describe("buildConversation: unreachable data sources", () => {
  it("shows one Can't-reach card, updated by each retry, until it's answered", () => {
    const source = {
      sourceId: "parallel-dev",
      name: "Parallel Dev",
      kind: "server",
      state: "unreachable",
      code: "ECONNREFUSED",
      detail: null,
      networkHint: "Needs WireGuard",
      seen: "preflight",
      skipped: false,
    } as const;
    const asked = buildConversation([
      ev({ type: "sourceCheckRequested", phase: "run", sources: [source], autoContinueAt: null }),
      ev({
        type: "sourceCheckRequested",
        phase: "run",
        sources: [{ ...source, code: "ETIMEDOUT" }],
        autoContinueAt: null,
      }),
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: "sources",
      lane: "lead",
      outcome: null,
      sources: [{ code: "ETIMEDOUT" }],
    });
    const answered = buildConversation([
      ev({ type: "sourceCheckRequested", phase: "run", sources: [source], autoContinueAt: AT }),
      ev({ type: "sourceCheckAnswered", phase: "run", outcome: "timedOut", unavailable: ["parallel-dev"] }),
    ]);
    expect(answered[0]).toMatchObject({ kind: "sources", outcome: "timedOut", autoContinueAt: AT });
  });
});

describe("withNotes", () => {
  it("shows a fix as a hand-off to the repo's specialist, its work in that repo's lane, and how it ended", () => {
    const items = buildConversation([
      ev({ type: "fixStarted", phase: "fix", repoId: "shop-web", specialist: "dbg-frontend-debugger" }),
      ev({ type: "agentText", phase: "fix", repoId: "shop-web", text: "Renaming quantity to qty" }),
      ev({
        type: "fixFinished",
        phase: "fix",
        repoId: "shop-web",
        outcome: "partial",
        summary: "Renamed; lint still fails",
        filesChanged: 2,
      }),
    ]);
    expect(items.map((item) => [item.kind, item.lane])).toEqual([
      ["handoff", "*"],
      ["message", "shop-web"],
      ["notice", "shop-web"],
    ]);
    expect(items[1]).toMatchObject({ agent: "dbg-frontend-debugger" });
    expect(items[2]).toMatchObject({
      tone: "warn",
      text: "Partly fixed shop-web (2 files). Details in Changes.",
    });
  });

  it("puts each local note right after the items that existed when it was added", () => {
    const items = buildConversation([
      ev({ type: "agentText", phase: "triage", text: "one" }),
      ev({ type: "agentText", phase: "triage", text: "two" }),
    ]);
    const merged = withNotes(items, [
      { id: "n-a", after: 1, tone: "run", text: "Triage · 0 repo investigations" },
      { id: "n-b", after: 2, tone: "err", text: "Unknown command /x" },
      { id: "n-c", after: 9, tone: "run", text: "later than the list" },
    ]);
    expect(merged.map((item) => (item.kind === "message" ? item.text : item.id))).toEqual([
      "one",
      "n-a",
      "two",
      "n-b",
      "n-c",
    ]);
    expect(merged[1]).toMatchObject({ kind: "notice", tone: "run", lane: "*" });
  });
});

const investigate = (repoId: string): StoredRunEvent =>
  ev({
    type: "investigationStarted",
    phase: "repoInvestigation",
    repoId,
    specialist: "dbg-api-debugger",
    focus: "contract",
  });

describe("Auto mode and cross-checks in the chat", () => {
  it("shows an Auto approval as a mark on its tool step, not as a card", () => {
    const items = buildConversation([
      ev({
        type: "toolCall",
        phase: "triage",
        toolUseId: "t1",
        toolName: "Bash",
        input: { command: "node repro.js" },
      }),
      ev({
        type: "approvalRequested",
        phase: "triage",
        approvalId: "a1",
        toolName: "Bash",
        input: { command: "node repro.js" },
        reason: "Bash is outside the read-only list.",
        toolUseId: "t1",
      }),
      ev({
        type: "approvalResolved",
        phase: "triage",
        approvalId: "a1",
        decision: "approved",
        note: null,
        via: "auto",
      }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["steps"]);
    expect(items[0]).toMatchObject({ steps: [{ id: "t1", autoApproved: true }] });
  });

  it("keeps the card when you decided it, or for older events that don't say who did", () => {
    const requested = ev({
      type: "approvalRequested",
      phase: "triage",
      approvalId: "a2",
      toolName: "Bash",
      input: { command: "npm test" },
      reason: "Bash is outside the read-only list.",
      toolUseId: null,
    });
    const items = buildConversation([
      requested,
      ev({ type: "approvalResolved", phase: "triage", approvalId: "a2", decision: "approved", note: null }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["approval"]);
  });

  it("labels the second hand-off to a repo as the cross-check round", () => {
    const items = buildConversation([
      investigate("shop-api"),
      ev({ type: "investigationCompleted", phase: "repoInvestigation", repoId: "shop-api", summary: "done" }),
      investigate("shop-api"),
    ]);
    expect(items.map((item) => (item.kind === "handoff" ? item.purpose : item.kind))).toEqual([
      "investigate",
      "crossCheck",
    ]);
  });
});

describe("currentActivity", () => {
  const at = (iso: string, stored: StoredRunEvent): StoredRunEvent => ({
    ...stored,
    event: { ...stored.event, at: iso },
  });

  it("says who is working on what, so quiet stretches never look stuck", () => {
    const activity = currentActivity([
      investigate("shop-web"),
      ev({
        type: "sessionStarted",
        phase: "repoInvestigation",
        repoId: "shop-web",
        sessionId: "s1",
        model: "opus",
        cwd: "/w",
      }),
      at(
        "2026-10-16T10:01:00.000Z",
        ev({
          type: "toolCall",
          phase: "repoInvestigation",
          repoId: "shop-web",
          toolUseId: "t1",
          toolName: "StructuredOutput",
          input: {},
        }),
      ),
      ev({ type: "sessionStarted", phase: "rcaSynthesis", sessionId: "s2", model: "opus", cwd: "/w" }),
    ]);
    expect(activity).toEqual([
      {
        lane: "shop-web",
        agent: "dbg-api-debugger",
        doing: "Writing findings",
        since: "2026-10-16T10:01:00.000Z",
        turn: false,
      },
      { lane: "lead", agent: "dbg-triage", doing: "Writing the RCA", since: AT, turn: false },
    ]);
  });

  it("goes back to the tool after an approval, and stays until the lane's work is over", () => {
    const events = [
      ev({ type: "sessionStarted", phase: "triage", sessionId: "s1", model: "opus", cwd: "/w" }),
      ev({ type: "toolCall", phase: "triage", toolUseId: "t1", toolName: "Bash", input: { command: "ls" } }),
      ev({
        type: "approvalRequested",
        phase: "triage",
        approvalId: "a1",
        toolName: "Bash",
        input: { command: "ls" },
        reason: "r",
        toolUseId: "t1",
      }),
    ];
    expect(currentActivity(events)[0]?.doing).toBe("Waiting for your approval");
    const resolved = [
      ...events,
      ev({
        type: "approvalResolved",
        phase: "triage",
        approvalId: "a1",
        decision: "approved",
        note: null,
        via: "auto",
      }),
    ];
    expect(currentActivity(resolved)[0]?.doing).toBe("Running Bash");
    // A finished session alone keeps the row (it's often resumed at once): no jump in the chat.
    const finished = [
      ...resolved,
      ev({
        type: "sessionCompleted",
        phase: "triage",
        sessionId: "s1",
        numTurns: 2,
        isError: false,
        durationMs: 9,
      }),
    ];
    expect(currentActivity(finished)).toHaveLength(1);
    // The next phase starting ends the Lead's triage work.
    expect(
      currentActivity([...finished, ev({ type: "status", phase: "run", status: "repoInvestigation" })]),
    ).toEqual([]);
  });

  it("keeps a specialist's row across a resumed session, and drops it when its findings are in", () => {
    const events = [
      investigate("shop-web"),
      ev({
        type: "sessionStarted",
        phase: "repoInvestigation",
        repoId: "shop-web",
        sessionId: "s1",
        model: "o",
        cwd: "/w",
      }),
      ev({
        type: "sessionCompleted",
        phase: "repoInvestigation",
        repoId: "shop-web",
        sessionId: "s1",
        numTurns: 9,
        isError: false,
        durationMs: 9,
      }),
    ];
    expect(currentActivity(events).map((a) => a.lane)).toEqual(["shop-web"]);
    const done = ev({
      type: "investigationCompleted",
      phase: "repoInvestigation",
      repoId: "shop-web",
      summary: "…",
    });
    expect(currentActivity([...events, done])).toEqual([]);
  });
});

describe("tool calls in the chat", () => {
  const call = (toolUseId: string, toolName: string, input: Record<string, unknown>): StoredRunEvent =>
    ev({ type: "toolCall", phase: "repoInvestigation", repoId: "shop-web", toolUseId, toolName, input });

  it("leaves out plumbing and names browser steps by what they're about", () => {
    const items = buildConversation([
      call("t1", "ToolSearch", { query: "select:navigate" }),
      call("t2", "mcp__claude-in-chrome__tabs_context_mcp", {}),
      call("t3", "mcp__claude-in-chrome__navigate", { tabId: 17, url: "http://localhost:5180/" }),
      call("t4", "mcp__claude-in-chrome__read_console_messages", { tabId: 17, onlyErrors: true }),
      call("t5", "Bash", { command: "node repro.js" }),
      call("t6", "mcp__claude-in-chrome__tabs_close_mcp", { tabId: 17 }),
    ]);
    expect(items).toHaveLength(1);
    const steps = items[0]?.kind === "steps" ? items[0].steps : [];
    expect(steps.map((step) => [step.toolName.split("__").at(-1), step.target])).toEqual([
      ["navigate", "http://localhost:5180/"],
      ["read_console_messages", "errors"],
      ["Bash", "node repro.js"],
    ]);
    expect(toolSummary(steps)).toBe("Chrome ×2, Bash");
  });

  it("drops ids that mean nothing to you from unknown tools", () => {
    expect(toolTarget("mcp__claude-in-chrome__upload_image", { tabId: 3, ref: "img" })).toBe('{"ref":"img"}');
  });
});

describe("answers before the RCA", () => {
  it("shows triage's likely cause, then each specialist's conclusion in its lane", () => {
    const items = buildConversation([
      ev({
        type: "likelyCause",
        phase: "triage",
        cause: {
          statement: "shop-web sends quantity",
          location: "shop-web:src/api/quote.js:6",
          confidence: "medium",
        },
      }),
      investigate("shop-web"),
      investigate("shop-api"),
      ev({
        type: "investigationCompleted",
        phase: "repoInvestigation",
        repoId: "shop-web",
        summary: "…",
        rootCause: {
          location: "shop-web:src/api/quote.js:6",
          mechanism: "Sends quantity; the API reads qty",
        },
        confidence: "high",
      }),
      ev({
        type: "investigationCompleted",
        phase: "repoInvestigation",
        repoId: "shop-api",
        summary: "…",
        rootCause: null,
        confidence: "medium",
      }),
    ]);
    const findings = items.flatMap((item) => (item.kind === "finding" ? [item] : []));
    expect(findings.map((f) => [f.lane, f.stage, f.location, f.confidence])).toEqual([
      ["lead", "likely", "shop-web:src/api/quote.js:6", "medium"],
      ["shop-web", "found", "shop-web:src/api/quote.js:6", "high"],
      ["shop-api", "clear", null, "medium"],
    ]);
    expect(findings[1]).toMatchObject({
      agent: "dbg-api-debugger",
      statement: "Sends quantity; the API reads qty",
    });
  });

  it("shows nothing extra for a finished investigation stored before conclusions were recorded", () => {
    const items = buildConversation([
      investigate("shop-web"),
      ev({ type: "investigationCompleted", phase: "repoInvestigation", repoId: "shop-web", summary: "old" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["handoff"]);
  });
});

describe("the Lead answering you", () => {
  const terminal = ev({ type: "status", phase: "run", status: "succeeded" });

  it("shows the Lead thinking from the start of its answer to its end, also after the run finished", () => {
    const started = ev({ type: "leadTurnStarted", phase: "triage" });
    const inside = ev({ type: "sessionStarted", phase: "triage", sessionId: "s9", model: "opus", cwd: "/w" });
    const answering = currentActivity([terminal, started, inside]);
    expect(answering).toEqual([
      expect.objectContaining({ lane: "lead", agent: "dbg-triage", doing: "Thinking", turn: true }),
    ]);
    expect(
      currentActivity([
        terminal,
        started,
        inside,
        ev({ type: "leadTurnEnded", phase: "triage", reason: "answered" }),
      ]),
    ).toEqual([]);
  });

  it("keeps counting from the start of the answer when the Lead's session starts, instead of going back to 0s", () => {
    const started: StoredRunEvent = {
      seq: 900,
      event: { runId: "run-1", at: AT, type: "leadTurnStarted", phase: "triage" },
    };
    const inside: StoredRunEvent = {
      seq: 901,
      event: {
        runId: "run-1",
        at: "2026-10-16T10:00:02.000Z",
        type: "sessionStarted",
        phase: "triage",
        sessionId: "s9",
        model: "sonnet",
        cwd: "/w",
      },
    };
    expect(currentActivity([terminal, started, inside])[0]?.since).toBe(AT);
  });
});

describe("the problem you reported", () => {
  it("opens the conversation as your first message, in every lane", () => {
    const items = buildConversation([ev({ type: "status", phase: "run", status: "triage" })], {
      problem: "Cart page crashes on null.toFixed",
      at: AT,
    });
    expect(items[0]).toMatchObject({
      kind: "message",
      mine: true,
      text: "Cart page crashes on null.toFixed",
      at: AT,
      lane: EVERY_LANE,
    });
  });
});

describe("Jira drafts in the conversation", () => {
  const draft = ev({
    type: "approvalRequested",
    phase: "run",
    approvalId: "j1",
    toolName: "addOrEditJiraIssueComment",
    input: { issueKey: "ABC-1", body: "RCA" },
    reason: "Post the RCA as a comment on ABC-1.",
    toolUseId: null,
    kind: "jiraComment",
  });

  it("shows the draft as a Jira card that follows its send, without marking the lane waiting", () => {
    const events = [
      ev({ type: "sessionStarted", phase: "triage", sessionId: "s1", model: "opus", cwd: "/w" }),
      draft,
      ev({ type: "approvalResolved", phase: "run", approvalId: "j1", decision: "approved", note: null }),
      ev({
        type: "jiraActionFinished",
        phase: "run",
        approvalId: "j1",
        issueKey: "ABC-1",
        outcome: "failed",
        detail: "Reconnect in Settings → Jira to allow writes.",
      }),
    ];
    const card = buildConversation(events).find((item) => item.kind === "approval");
    expect(card).toMatchObject({
      approvalKind: "jiraComment",
      decision: "approved",
      jiraSend: { outcome: "failed", detail: "Reconnect in Settings → Jira to allow writes." },
    });
    expect(currentActivity(events.slice(0, 2)).map((a) => a.doing)).toEqual(["Triaging"]);
  });
});

describe("buildConversation: the Lead's notes and RCA updates", () => {
  it("says when an agent never read a Lead note, in that agent's lane", () => {
    const items = buildConversation([
      ev({
        type: "leadNoteUndelivered",
        phase: "repoInvestigation",
        repoId: "shop-api",
        message: "Look at the cache.",
      }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: "notice",
        lane: "shop-api",
        tone: "neutral",
        text: "shop-api never read the Lead's note: Look at the cache.",
      }),
    ]);
  });
});
