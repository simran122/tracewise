import { describe, expect, it } from "vitest";
import { IllegalStateTransitionError, ValidationError } from "../../../src/server/core/errors.js";
import { RepoInvestigation } from "../../../src/server/domain/run/repo-investigation.js";
import { RunRequestBuilder } from "../../../src/server/domain/run/run-request.js";
import { QueuedState } from "../../../src/server/domain/run/run-state.js";
import { Run } from "../../../src/server/domain/run/run.js";
import { sampleProject, sampleRca, sampleRequest, sampleTriagePlan } from "../../support/samples.js";

const newRun = (): Run => new Run("run-1", sampleRequest(), new Date());

describe("RunState (State pattern)", () => {
  it("walks the happy path triage → investigation → synthesis → succeeded", () => {
    const run = newRun();
    expect(run.status).toBe("queued");
    run.startTriage();
    run.recordTriage(sampleTriagePlan(), "triage-session");
    run.beginInvestigation([
      new RepoInvestigation("shop-web", "dbg-frontend-debugger", "focus", "/repos/shop-web"),
    ]);
    run.beginSynthesis();
    run.succeed(sampleRca());
    expect(run.status).toBe("succeeded");
    expect(run.isTerminal).toBe(true);
    expect(run.rca?.title).toContain("Cart total");
    expect(run.triageSessionId).toBe("triage-session");
  });

  it("returns to the interrupted phase after approval, reply, or a usage-limit pause", () => {
    const run = newRun();
    run.startTriage();
    run.beginInvestigation([]);
    for (const suspend of [
      () => {
        run.awaitApproval();
      },
      () => {
        run.awaitUserReply();
      },
      () => {
        run.pauseForUsageLimit();
      },
    ]) {
      suspend();
      expect(run.status).not.toBe("repoInvestigation");
      run.resume();
      expect(run.status).toBe("repoInvestigation");
    }
  });

  it("supports the sandbox question before triage", () => {
    const state = new QueuedState().requestSandboxChoice();
    expect(state.status).toBe("awaitingSandboxChoice");
    expect(state.startTriage().status).toBe("triage");
  });

  it.each([
    [
      "succeed before synthesis",
      (run: Run) => {
        run.succeed(sampleRca());
      },
    ],
    [
      "begin synthesis from queued",
      (run: Run) => {
        run.beginSynthesis();
      },
    ],
    [
      "resume when not suspended",
      (run: Run) => {
        run.resume();
      },
    ],
    [
      "pause while queued",
      (run: Run) => {
        run.pauseForUsageLimit();
      },
    ],
  ])("rejects: %s", (_label, act) => {
    expect(() => {
      act(newRun());
    }).toThrow(IllegalStateTransitionError);
  });

  it("allows no transitions once terminal", () => {
    const run = newRun();
    run.stop();
    expect(run.status).toBe("stopped");
    expect(() => {
      run.fail("late");
    }).toThrow(IllegalStateTransitionError);
    expect(() => {
      run.startTriage();
    }).toThrow(IllegalStateTransitionError);
  });

  it("records failure reasons and time-outs", () => {
    const failed = newRun();
    failed.startTriage();
    failed.fail("boom");
    expect(failed.failure).toBe("boom");

    const timedOut = newRun();
    timedOut.startTriage();
    timedOut.timeOut();
    expect(timedOut.status).toBe("timedOut");
  });
});

describe("RepoInvestigation", () => {
  it("moves pending → running → completed and rejects out-of-order changes", () => {
    const investigation = new RepoInvestigation("shop-api", "dbg-api-debugger", "focus", "/repos/shop-api");
    expect(() => {
      investigation.fail("x");
    }).toThrow(IllegalStateTransitionError);
    investigation.start();
    investigation.fail("crashed");
    expect(investigation.status).toBe("failed");
    expect(investigation.failure).toBe("crashed");
    expect(() => {
      investigation.start();
    }).toThrow(IllegalStateTransitionError);
  });
});

describe("RunRequestBuilder", () => {
  it("builds a validated request", () => {
    const request = new RunRequestBuilder()
      .forProject(sampleProject())
      .inEnvironment("local")
      .withProblem("  broken  ")
      .usingModel("opus")
      .withSandbox(true)
      .pinSpecialist("dbg-api-debugger")
      .build();
    expect(request).toMatchObject({ problem: "broken", sandbox: true, pinnedSpecialist: "dbg-api-debugger" });
  });

  it.each([
    ["no project", new RunRequestBuilder().inEnvironment("local").withProblem("x").usingModel("opus")],
    [
      "no problem",
      new RunRequestBuilder().forProject(sampleProject()).inEnvironment("local").usingModel("opus"),
    ],
    ["no model", new RunRequestBuilder().forProject(sampleProject()).inEnvironment("local").withProblem("x")],
  ])("rejects %s", (_label, builder) => {
    expect(() => builder.build()).toThrow(ValidationError);
  });

  it("rejects an environment the project does not have", () => {
    const builder = new RunRequestBuilder()
      .forProject(sampleProject())
      .inEnvironment("production")
      .withProblem("x")
      .usingModel("opus");
    expect(() => builder.build()).toThrow(/no production environment/);
  });
});
