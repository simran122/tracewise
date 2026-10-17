import { describe, expect, it } from "vitest";
import type { RunEventDto, StoredRunEvent } from "../../../shared/schemas/events.js";
import { buildConversation, withNotes } from "./conversation.js";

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
      text: "Partly fixed shop-web (2 files): Renamed; lint still fails",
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
