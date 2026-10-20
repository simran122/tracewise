import { describe, expect, it } from "vitest";
import {
  DIGEST_MAX_CHARS,
  type DigestRun,
  RunActivityTracker,
  RunStatusDigest,
} from "../../../src/server/application/run-status.js";
import { LeadInbox } from "../../../src/server/application/lead-channel.js";
import {
  ApprovalRequested,
  ApprovalResolved,
  FixFinished,
  FixStarted,
  InvestigationCompleted,
  InvestigationFailed,
  InvestigationStarted,
  RunStatusChanged,
  SessionStarted,
  ToolCallRequested,
} from "../../../src/server/domain/run/run-events.js";
import { FixedClock } from "../../support/fakes.js";
import { sampleRca } from "../../support/samples.js";

const AT = new Date("2026-10-20T11:04:00.000Z");
const web = { phase: "repoInvestigation", repoId: "shop-web" } as const;
const api = { phase: "repoInvestigation", repoId: "shop-api" } as const;
const fixWeb = { phase: "fix", repoId: "shop-web" } as const;

const live = (overrides: Partial<DigestRun> = {}): DigestRun => ({
  id: "run-1",
  status: "repoInvestigation",
  request: { mode: "auto", sandbox: true },
  rca: null,
  ...overrides,
});

const setup = () => {
  const tracker = new RunActivityTracker();
  const inbox = new LeadInbox();
  const clock = new FixedClock(new Date("2026-10-20T11:10:00.000Z"));
  const digest = new RunStatusDigest(tracker, inbox, clock);
  const emit = tracker.notify.bind(tracker);
  emit(new RunStatusChanged("run-1", AT, { phase: "run" }, "repoInvestigation"));
  return { tracker, inbox, digest, emit };
};

describe("RunActivityTracker + RunStatusDigest (the Lead's view of its run)", () => {
  it("tracks each lane from its events: phase, step, session, tools, approvals, outcome, unread notes", () => {
    const { tracker, inbox, digest, emit } = setup();
    emit(new InvestigationStarted("run-1", AT, web, "shop-web", "dbg-frontend-debugger", "focus"));
    emit(new InvestigationStarted("run-1", AT, api, "shop-api", "dbg-api-debugger", "focus"));
    emit(new SessionStarted("run-1", AT, web, "web-session-1234", "opus", "/repos/shop-web"));
    emit(new ToolCallRequested("run-1", AT, web, "t1", "Read", { file_path: "src/api/quote.js" }));
    emit(new ToolCallRequested("run-1", AT, web, "t2", "ToolSearch", { query: "x" }));
    emit(new ToolCallRequested("run-1", AT, web, "t3", "Bash", { command: "npm test" }));
    emit(new ApprovalRequested("run-1", AT, web, "a1", "Bash", { command: "npm test" }, "why", "t3", "tool"));
    emit(new ApprovalResolved("run-1", AT, web, "a1", "approved", null, "auto"));
    emit(new ApprovalRequested("run-1", AT, web, "a2", "Bash", { command: "rm x" }, "why", null, "tool"));
    emit(
      new InvestigationCompleted("run-1", AT, api, "shop-api", "summary prose", {
        rootCause: { location: "shop-api:src/q.js:4", mechanism: "multiplies by qty" },
        confidence: "high",
      }),
    );
    inbox.push("run-1", "shop-web", "check qty");

    const [webLane, apiLane] = tracker.lanes("run-1");
    expect(webLane).toMatchObject({
      repoId: "shop-web",
      phase: "investigation",
      working: true,
      doing: "Waiting for your approval",
      sessionId: "web-session-1234",
      tools: 2,
      recent: ["Read src/api/quote.js", "Bash npm test"],
      pendingApprovals: 1,
      autoApproved: 1,
    });
    expect(apiLane).toMatchObject({
      working: false,
      outcome: "root-cause candidate at shop-api:src/q.js:4 (high)",
    });
    expect(tracker.runningLanes("run-1")).toEqual(["shop-web"]);

    const text = digest.render(live());
    expect(text.startsWith("<run_status>\n")).toBe(true);
    expect(text.endsWith("\n</run_status>")).toBe(true);
    expect(text).toContain("mode: Auto");
    expect(text).toContain("status: repoInvestigation");
    expect(text).toContain(
      "- shop-web · dbg-frontend-debugger · investigation · working: Waiting for your approval",
    );
    expect(text).toContain("approvals: 1 waiting, 1 auto-approved");
    expect(text).toContain("unread notes: 1");
    // Metadata only: never an agent's prose.
    expect(text).not.toContain("summary prose");
  });

  it("names the run mode and keeps the phase through an approval wait", () => {
    const { digest, emit } = setup();
    emit(new RunStatusChanged("run-1", AT, { phase: "run" }, "fixing"));
    emit(new RunStatusChanged("run-1", AT, { phase: "run" }, "awaitingApproval"));
    const text = digest.render(
      live({ status: "awaitingApproval", request: { mode: "manual", sandbox: false } }),
    );
    expect(text).toContain("mode: Manual");
    expect(text).toContain("sandbox off");
    expect(text).toContain("status: awaitingApproval · phase: fix");
  });

  it("states the fix per lane while it runs, not the RCA's stale 'proposed'", () => {
    const { digest, emit } = setup();
    emit(new FixStarted("run-1", AT, fixWeb, "shop-web", "dbg-frontend-debugger"));
    for (const id of ["e1", "e2", "e3"])
      emit(new ToolCallRequested("run-1", AT, fixWeb, id, "Edit", { file_path: "src/a.ts" }));
    const fixing = live({ status: "fixing", rca: sampleRca() });
    expect(digest.fixState(fixing)).toBe("fixing shop-web since 11:04 UTC, 3 edits, auto-approved");
    emit(new FixFinished("run-1", AT, fixWeb, "shop-web", "applied", "done", 1));
    expect(digest.fixState(fixing)).toContain("proposed, not applied");
    expect(digest.render(fixing)).toContain("outcome: fix applied, 1 files changed");
  });

  it("redacts and shortens tool targets", () => {
    const { tracker, emit } = setup();
    emit(new InvestigationStarted("run-1", AT, web, "shop-web", "dbg-frontend-debugger", "focus"));
    emit(
      new ToolCallRequested("run-1", AT, web, "t1", "Bash", {
        command: `curl -H "Authorization: Bearer abcdefghijklmnop" https://x.example/${"a".repeat(200)}`,
      }),
    );
    const [lane] = tracker.lanes("run-1");
    const target = lane?.recent[0] ?? "";
    expect(target).not.toContain("abcdefghijklmnop");
    expect(target.length).toBeLessThanOrEqual(70);
  });

  it("stays within its size cap with many busy lanes", () => {
    const { digest, emit } = setup();
    for (let i = 0; i < 12; i++) {
      const source = { phase: "repoInvestigation", repoId: `repo-${String(i)}` } as const;
      emit(new InvestigationStarted("run-1", AT, source, `repo-${String(i)}`, "dbg-debugger", "f"));
      for (let t = 0; t < 6; t++)
        emit(
          new ToolCallRequested("run-1", AT, source, `t${String(i)}${String(t)}`, "Read", {
            file_path: "x".repeat(80),
          }),
        );
    }
    const text = digest.render(live());
    expect(text.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(text.endsWith("</run_status>")).toBe(true);
  });

  it("is cleared when the run ends, and ignores a finished run's later events", () => {
    const { tracker, emit } = setup();
    emit(new InvestigationStarted("run-1", AT, web, "shop-web", "dbg-frontend-debugger", "focus"));
    emit(new InvestigationFailed("run-1", AT, web, "shop-web", "Stopped by you"));
    expect(tracker.lanes("run-1")[0]?.outcome).toBe("failed: Stopped by you");
    tracker.forget("run-1");
    emit(new ToolCallRequested("run-1", AT, { phase: "triage" }, "t9", "Read", { file_path: "a" }));
    emit(new RunStatusChanged("run-1", AT, { phase: "run" }, "succeeded"));
    expect(tracker.lanes("run-1")).toEqual([]);
    expect(tracker.phase("run-1")).toBeNull();
  });
});

describe("LeadInbox", () => {
  it("counts unread notes and hands back the unread ones when the run is forgotten", () => {
    const inbox = new LeadInbox();
    inbox.push("run-1", "shop-web", "a");
    inbox.push("run-1", "shop-api", "b");
    inbox.push("run-2", "shop-web", "c");
    expect(inbox.unread("run-1", "shop-web")).toBe(1);
    inbox.take("run-1", "shop-api");
    expect(inbox.forgetRun("run-1")).toEqual([{ repoId: "shop-web", message: "a" }]);
    expect(inbox.unread("run-2", "shop-web")).toBe(1);
  });
});
