import { describe, expect, it } from "vitest";
import { Database } from "../../../src/server/persistence/database.js";
import {
  RunEventLog,
  RunStore,
  SqliteApprovalStore,
  ProjectStore,
} from "../../../src/server/persistence/stores.js";
import { RepoInvestigation } from "../../../src/server/domain/run/repo-investigation.js";
import { AgentText, RunStatusChanged } from "../../../src/server/domain/run/run-events.js";
import { Run } from "../../../src/server/domain/run/run.js";
import { Approval } from "../../../src/server/domain/approval/approval.js";
import { FixedClock } from "../../support/fakes.js";
import {
  sampleFindings,
  sampleProject,
  sampleRca,
  sampleRequest,
  sampleTriagePlan,
} from "../../support/samples.js";

const setup = () => {
  const db = new Database(":memory:");
  const clock = new FixedClock();
  return { db, clock };
};

describe("Database", () => {
  it("applies migrations once and is reusable", () => {
    const { db } = setup();
    expect(() => {
      db.run("INSERT INTO settings (key, value_json) VALUES ('a', '1')");
    }).not.toThrow();
  });
});

describe("ProjectStore", () => {
  it("saves, lists and loads projects", () => {
    const { db, clock } = setup();
    const store = new ProjectStore(db, clock);
    store.save(sampleProject().toDto());
    store.save(sampleProject().toDto());
    expect(store.list()).toHaveLength(1);
    expect(store.get("sample-shop")?.primaryRepo.id).toBe("shop-web");
    expect(store.get("ghost")).toBeNull();
  });
});

describe("RunStore", () => {
  it("round-trips a full run snapshot with investigations, triage and RCA", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const run = new Run("run-1", sampleRequest(), clock.now());
    store.save(run);
    expect(store.get("run-1")).toMatchObject({ status: "queued", rca: null, investigations: [] });

    run.startTriage();
    run.recordTriage(sampleTriagePlan(), "triage-session");
    const investigation = new RepoInvestigation(
      "shop-web",
      "dbg-frontend-debugger",
      "focus",
      "/repos/shop-web",
    );
    run.beginInvestigation([investigation]);
    investigation.start();
    investigation.complete(sampleFindings("shop-web", "dbg-frontend-debugger"));
    run.beginSynthesis();
    run.succeed(sampleRca());
    store.save(run);

    const detail = store.get("run-1");
    expect(detail).toMatchObject({ status: "succeeded", mode: "approve", sandbox: false });
    expect(detail?.title).toBe(sampleRca().title);
    expect(detail?.triage?.assignments).toHaveLength(2);
    expect(detail?.investigations[0]).toMatchObject({ repoId: "shop-web", status: "completed" });
    expect(store.list({ projectId: "sample-shop" })).toHaveLength(1);
  });

  it("marks runs interrupted by a restart as failed", () => {
    const { db, clock } = setup();
    const store = new RunStore(db, clock);
    const run = new Run("run-2", sampleRequest(), clock.now());
    run.startTriage();
    store.save(run);
    expect(store.failInterrupted("restarted")).toBe(1);
    expect(store.get("run-2")).toMatchObject({ status: "failed", failure: "restarted" });
  });
});

describe("RunEventLog", () => {
  it("assigns per-run sequence numbers, replays after a cursor, and notifies live listeners", () => {
    const { db, clock } = setup();
    const log = new RunEventLog(db, clock);
    const live: number[] = [];
    const unsubscribe = log.subscribe((stored) => live.push(stored.seq));

    log.notify(new RunStatusChanged("run-1", clock.now(), { phase: "run" }, "triage"));
    log.notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "reading"));
    log.notify(new AgentText("run-2", clock.now(), { phase: "triage" }, "other run"));
    unsubscribe();
    log.notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "after unsubscribe"));

    expect(live).toEqual([1, 2, 1]);
    expect(log.since("run-1", 0).map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(log.since("run-1", 2).map((s) => s.event.type)).toEqual(["agentText"]);
    expect(new RunEventLog(db, clock).since("run-1", 0)).toHaveLength(3);
  });

  it("continues numbering after a restart", () => {
    const { db, clock } = setup();
    new RunEventLog(db, clock).notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "a"));
    const restarted = new RunEventLog(db, clock);
    restarted.notify(new AgentText("run-1", clock.now(), { phase: "triage" }, "b"));
    expect(restarted.since("run-1", 0).map((s) => s.seq)).toEqual([1, 2]);
  });
});

describe("SqliteApprovalStore", () => {
  it("saves and filters approvals", () => {
    const { db, clock } = setup();
    const store = new SqliteApprovalStore(db);
    const approval = new Approval(
      "a1",
      "run-1",
      "tool",
      { phase: "triage" },
      "Bash",
      { command: "npm test" },
      "why",
      clock.now(),
    );
    store.save(approval.snapshot());
    expect(store.list({ status: "pending" })).toHaveLength(1);
    approval.decide("approved", "dashboard", null, clock.now());
    store.save(approval.snapshot());
    expect(store.list({ status: "pending" })).toHaveLength(0);
    expect(store.list({ runId: "run-1" })[0]).toMatchObject({ status: "approved", decidedVia: "dashboard" });
  });
});
