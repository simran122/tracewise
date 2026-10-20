import { describe, expect, it } from "vitest";
import type { RunDetail } from "../../../src/shared/schemas/api.js";
import type { JiraConnection, JiraTicketLookup } from "../../../src/shared/schemas/jira.js";
import { JiraActionFailedError, ValidationError } from "../../../src/server/core/errors.js";
import type { ApprovalSnapshot } from "../../../src/server/domain/approval/approval.js";
import {
  JiraActionFinished,
  RcaReady,
  type RunEvent,
  RunStatusChanged,
} from "../../../src/server/domain/run/run-events.js";
import type { RunStatus } from "../../../src/server/domain/run/run-state.js";
import { JiraActionExecutor } from "../../../src/server/jira-actions/jira-action-executor.js";
import { JiraDraftObserver } from "../../../src/server/jira-actions/jira-draft-observer.js";
import { JiraDrafts } from "../../../src/server/jira-actions/jira-drafts.js";
import { ApprovalBroker } from "../../../src/server/permissions/approval-broker.js";
import { Database } from "../../../src/server/persistence/database.js";
import { SqliteJiraActionStore } from "../../../src/server/persistence/jira-action-store.js";
import { SqliteApprovalStore } from "../../../src/server/persistence/stores.js";
import { JiraCommentRenderer } from "../../../src/server/reporting/jira-comment-renderer.js";
import { FakeJiraWriter, ME, SITE } from "../../support/fake-atlassian.js";
import { FixedClock, SequentialIds } from "../../support/fakes.js";
import { sampleRca } from "../../support/samples.js";

const KEY = "ABC-123";
const RUN_ID = "run-1";
const at = new Date("2026-10-20T10:00:00.000Z");

const ticket = (overrides: Partial<NonNullable<JiraTicketLookup["ticket"]>> = {}): JiraTicketLookup => ({
  ticket: {
    key: KEY,
    summary: "Cart total crashes",
    status: "To Do",
    project: "ABC",
    description: "",
    assigneeAccountId: ME.accountId,
    comments: [],
    attachmentNames: [],
    ...overrides,
  },
  currentUserAccountId: ME.accountId,
});

const runDetail = (
  trigger: RunDetail["trigger"],
  triggerReference: string | null,
  mode: RunDetail["mode"] = "manual",
): RunDetail => ({
  id: RUN_ID,
  projectId: "sample-shop",
  environment: "local",
  mode,
  model: "opus",
  effort: null,
  problem: "Cart crashes",
  status: "triage",
  trigger,
  title: null,
  createdAt: at.toISOString(),
  updatedAt: at.toISOString(),
  sandbox: false,
  triggerReference,
  triage: null,
  rca: null,
  brief: null,
  failure: null,
  investigations: [],
});

const setUp = (run: RunDetail = runDetail("jira", KEY)) => {
  const db = new Database(":memory:");
  const clock = new FixedClock(at);
  const approvals = new SqliteApprovalStore(db);
  const records = new SqliteJiraActionStore(db, approvals, clock);
  const published: RunEvent[] = [];
  const events = { publish: (event: RunEvent) => published.push(event) };
  const drafts = new JiraDrafts(records, events, new SequentialIds(), clock);
  const renderer = new JiraCommentRenderer();
  const observer = new JiraDraftObserver({
    drafts,
    runs: { get: (id) => (id === run.id ? run : null) },
    renderComment: (report) => renderer.render(report),
  });
  const writer = new FakeJiraWriter();
  const state = {
    connection: { connected: true, jiraWrite: true } as JiraConnection,
    lookup: ticket(),
    ticketReads: 0,
  };
  const executor = new JiraActionExecutor({
    records,
    connection: { status: () => Promise.resolve(state.connection) },
    jira: {
      myTickets: () => Promise.resolve([]),
      ticket: () => {
        state.ticketReads += 1;
        return Promise.resolve(state.lookup);
      },
    },
    site: () => Promise.resolve(SITE),
    writer,
    events,
    clock,
  });
  const status = (value: RunStatus): void => {
    observer.notify(new RunStatusChanged(run.id, at, { phase: "run" }, value));
  };
  const rcaReady = (): void => {
    observer.notify(new RcaReady(run.id, at, { phase: "rcaSynthesis" }, sampleRca()));
  };
  const all = (): ApprovalSnapshot[] =>
    approvals
      .list({ kinds: ["jiraComment", "jiraTransition"] })
      .map((dto) => ({ ...dto, source: { phase: "run" } }));
  const draftComment = (): ApprovalSnapshot =>
    drafts.draft({
      runId: run.id,
      purpose: "manual",
      reason: `Post the RCA as a comment on ${KEY}.`,
      draft: {
        kind: "jiraComment",
        payload: { issueKey: KEY, body: "**Tracewise RCA**\n\nRoot cause found." },
      },
    });
  return {
    db,
    approvals,
    records,
    drafts,
    observer,
    executor,
    writer,
    state,
    published,
    status,
    rcaReady,
    all,
    draftComment,
  };
};

describe("JiraDraftObserver", () => {
  it("drafts the start and success moves and the RCA comment for a Jira-triggered run, once each", () => {
    const t = setUp();
    t.status("triage");
    t.rcaReady();
    t.status("succeeded");
    // "Fix it" succeeds again and publishes a merged RCA: no second round of drafts.
    t.status("fixing");
    t.status("succeeded");
    t.rcaReady();

    const drafts = t.all().sort((a, b) => a.id.localeCompare(b.id));
    expect(drafts.map((d) => [d.kind, d.status, d.input])).toEqual([
      // Replaced by "In Review" while still pending, so it can't move the ticket back later.
      ["jiraTransition", "expired", { issueKey: KEY, toStatus: "In Progress" }],
      [
        "jiraComment",
        "pending",
        { issueKey: KEY, body: expect.stringContaining("Tracewise RCA") as unknown },
      ],
      ["jiraTransition", "pending", { issueKey: KEY, toStatus: "In Review" }],
    ]);
    expect(drafts.map((d) => d.toolName)).toEqual([
      "transitionJiraIssue",
      "addOrEditJiraIssueComment",
      "transitionJiraIssue",
    ]);
    // Drafting writes nothing.
    expect(t.writer.writes).toEqual([]);
  });

  it("drafts nothing for a run that wasn't started from Jira", () => {
    for (const run of [
      runDetail("dashboard", null),
      runDetail("jira", "not a key"),
      runDetail("slack", KEY),
    ]) {
      const t = setUp(run);
      t.status("triage");
      t.rcaReady();
      t.status("succeeded");
      expect(t.all()).toEqual([]);
      expect(t.published).toEqual([]);
    }
  });

  it("in Auto mode a Jira draft still waits for you: never approved automatically", () => {
    const t = setUp(runDetail("jira", KEY, "auto"));
    t.status("triage");
    const [draft] = t.all();
    expect(draft).toMatchObject({ status: "pending", decidedVia: null });
    expect(() => {
      t.drafts.decide(draft?.id ?? "", true, "auto", null);
    }).toThrow(ValidationError);
    expect(t.all()[0]?.status).toBe("pending");
    // The broker's Auto path refuses Jira kinds too.
    const broker = new ApprovalBroker(
      t.approvals,
      { publish: () => undefined },
      new SequentialIds(),
      new FixedClock(),
      1000,
    );
    expect(() =>
      broker.approveAutomatically({
        runId: RUN_ID,
        kind: "jiraComment",
        source: { phase: "run" },
        toolName: "addOrEditJiraIssueComment",
        input: { issueKey: KEY, body: "x" },
        reason: "r",
        toolUseId: null,
      }),
    ).toThrow(ValidationError);
  });

  it("replaces a still-pending older draft of the same kind for the same ticket", () => {
    const t = setUp();
    t.status("triage");
    t.status("succeeded");
    const byStatus = Object.fromEntries(t.all().map((d) => [String(d.input["toStatus"]), d]));
    expect(byStatus["In Progress"]).toMatchObject({
      status: "expired",
      decidedVia: "system",
      note: "Replaced by a newer draft.",
    });
    expect(byStatus["In Review"]?.status).toBe("pending");
  });

  it("announces drafts as approvals of their kind, so the chat shows them without pausing the run", () => {
    const t = setUp();
    t.status("triage");
    expect(t.published.map((e) => [e.constructor.name, "kind" in e ? e.kind : null])).toEqual([
      ["ApprovalRequested", "jiraTransition"],
    ]);
  });
});

describe("JiraActionExecutor", () => {
  it("refuses a pending, denied or expired draft, and writes nothing", async () => {
    const t = setUp();
    const pending = t.draftComment();
    await expect(t.executor.send(pending.id, "approve")).rejects.toThrow(/pending, not approved/);

    const denied = t.draftComment(); // replaces `pending` (expired)
    t.drafts.decide(denied.id, false, "dashboard", "not now");
    await expect(t.executor.send(pending.id, "approve")).rejects.toThrow(/expired, not approved/);
    await expect(t.executor.send(denied.id, "approve")).rejects.toThrow(/denied, not approved/);
    await expect(t.executor.send(denied.id, "sendAgain")).rejects.toThrow(ValidationError);
    expect(t.writer.writes).toEqual([]);
    expect(t.state.ticketReads).toBe(0);
  });

  it("sends exactly the approved comment, once, even on a double click", async () => {
    const t = setUp();
    const draft = t.draftComment();
    t.drafts.decide(draft.id, true, "dashboard", null);
    const results = await Promise.allSettled([
      t.executor.send(draft.id, "approve"),
      t.executor.send(draft.id, "approve"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(t.executor.send(draft.id, "approve")).rejects.toThrow(/already sent/);
    expect(t.writer.writes).toEqual([
      {
        tool: "addComment",
        cloudId: SITE.cloudId,
        issueKey: KEY,
        body: "**Tracewise RCA**\n\nRoot cause found.",
      },
    ]);
    expect(t.records.action(draft.id)).toMatchObject({ state: "sent", attempts: 1 });
    expect(t.published.at(-1)).toBeInstanceOf(JiraActionFinished);
    expect(t.published.at(-1)).toMatchObject({ outcome: "sent", issueKey: KEY });
  });

  it("refuses a payload that changed after it was drafted", async () => {
    const t = setUp();
    const draft = t.draftComment();
    const approved = t.drafts.decide(draft.id, true, "dashboard", null);
    t.records.saveApproval({ ...approved, input: { issueKey: KEY, body: "something else" } });
    await expect(t.executor.send(draft.id, "approve")).rejects.toThrow(/changed after/);
    expect(t.writer.writes).toEqual([]);
  });

  it("re-checks ownership right before writing: a reassigned ticket is refused", async () => {
    const t = setUp();
    const draft = t.draftComment();
    t.drafts.decide(draft.id, true, "dashboard", null);
    t.state.lookup = ticket({ assigneeAccountId: "712020:someone-else" });
    await expect(t.executor.send(draft.id, "approve")).rejects.toThrow(/isn't assigned to you/);
    expect(t.writer.writes).toEqual([]);
    expect(t.records.action(draft.id)).toMatchObject({ state: "failed" });
  });

  it("moves the ticket by the transition to the approved status, or says why it can't", async () => {
    const t = setUp();
    t.status("succeeded");
    const [draft] = t.all();
    t.drafts.decide(draft?.id ?? "", true, "dashboard", null);
    await t.executor.send(draft?.id ?? "", "approve");
    expect(t.writer.writes).toEqual([
      { tool: "transition", cloudId: SITE.cloudId, issueKey: KEY, transitionId: "31" },
    ]);

    const done = setUp();
    done.status("succeeded");
    const [stuck] = done.all();
    done.drafts.decide(stuck?.id ?? "", true, "dashboard", null);
    done.state.lookup = ticket({ status: "Done" });
    done.writer.available = [{ id: "4", toStatus: "To Do" }];
    await expect(done.executor.send(stuck?.id ?? "", "approve")).rejects.toBeInstanceOf(
      JiraActionFailedError,
    );
    expect(done.records.action(stuck?.id ?? "")).toMatchObject({
      state: "failed",
      detail: "No 'In Review' transition from 'Done'",
    });
    expect(done.writer.writes).toEqual([]);
  });

  it("needs no write when the ticket is already in that status", async () => {
    const t = setUp();
    t.status("triage");
    const [draft] = t.all();
    t.drafts.decide(draft?.id ?? "", true, "dashboard", null);
    t.state.lookup = ticket({ status: "In Progress" });
    expect(await t.executor.send(draft?.id ?? "", "approve")).toMatchObject({
      detail: "Already In Progress",
    });
    expect(t.writer.writes).toEqual([]);
    expect(t.writer.transitionReads).toBe(0);
  });

  it("fails with a clear reason without Jira write, and sends again only on Send again", async () => {
    const t = setUp();
    const draft = t.draftComment();
    t.drafts.decide(draft.id, true, "dashboard", null);
    t.state.connection = { connected: true, jiraWrite: false };
    await expect(t.executor.send(draft.id, "approve")).rejects.toThrow(
      "Reconnect in Settings → Jira to allow writes.",
    );
    expect(t.records.action(draft.id)).toMatchObject({
      state: "failed",
      attempts: 1,
      detail: "Reconnect in Settings → Jira to allow writes.",
    });
    expect(t.published.at(-1)).toMatchObject({ outcome: "failed" });

    // Nothing retries by itself; approving again isn't a send either.
    await expect(t.executor.send(draft.id, "approve")).rejects.toThrow(/use Send again/);
    expect(t.writer.writes).toEqual([]);

    t.state.connection = { connected: true, jiraWrite: true };
    await t.executor.send(draft.id, "sendAgain");
    expect(t.writer.writes).toHaveLength(1);
    expect(t.records.action(draft.id)).toMatchObject({ state: "sent", attempts: 2, detail: null });
    await expect(t.executor.send(draft.id, "sendAgain")).rejects.toThrow(/already sent/);
    expect(t.writer.writes).toHaveLength(1);
  });

  it("records Atlassian's refusal and an unconnected login as failures", async () => {
    const t = setUp();
    const draft = t.draftComment();
    t.drafts.decide(draft.id, true, "dashboard", null);
    t.writer.failWith = new Error("Jira (addOrEditJiraIssueComment): You do not have permission");
    await expect(t.executor.send(draft.id, "approve")).rejects.toThrow(/do not have permission/);
    expect(t.records.action(draft.id)?.state).toBe("failed");

    t.state.connection = { connected: false, jiraWrite: false };
    await expect(t.executor.send(draft.id, "sendAgain")).rejects.toThrow(/isn't connected/);
  });

  it("marks a send cut off by a restart as failed, never re-sending it", () => {
    const t = setUp();
    const draft = t.draftComment();
    t.drafts.decide(draft.id, true, "dashboard", null);
    expect(t.records.claim(draft.id, "drafted")).toBe(true);
    expect(t.records.failInterrupted("Tracewise stopped while sending.")).toBe(1);
    expect(t.records.action(draft.id)).toMatchObject({
      state: "failed",
      detail: "Tracewise stopped while sending.",
    });
    expect(t.writer.writes).toEqual([]);
  });
});

describe("JiraCommentRenderer", () => {
  const renderer = new JiraCommentRenderer();

  it("renders the RCA as a Markdown comment without evidence excerpts or diffs", () => {
    const body = renderer.render(sampleRca());
    expect(
      body.startsWith(`**Tracewise RCA: ${sampleRca().title}**\n\n**Root cause:** The web client sends`),
    ).toBe(true);
    expect(body).toContain("## Root cause");
    expect(body).toContain("**Location:** shop-web:src/api/quote.js:6");
    expect(body).toContain("Rename to qty");
    expect(body).not.toContain("## Evidence");
    expect(body).not.toContain("quantity: line.count,"); // the evidence excerpt and the diff
    expect(body).not.toContain("```");
  });

  it("stays within Jira's comment limit", () => {
    const huge = sampleRca({ summary: "x".repeat(40_000), prevention: ["y".repeat(10_000)] });
    const body = renderer.render(huge);
    expect(body.length).toBeLessThanOrEqual(30_000);
    expect(body.endsWith("_(Shortened to fit Jira; the full RCA is in Tracewise.)_")).toBe(true);
  });
});
