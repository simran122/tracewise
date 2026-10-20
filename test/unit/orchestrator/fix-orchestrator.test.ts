import { describe, expect, it } from "vitest";
import { AgentCatalog } from "../../../src/server/agents/agent-catalog.js";
import { PhasePromptFactory } from "../../../src/server/agents/phase-prompts.js";
import { NO_BROWSER } from "../../../src/server/browser/browser-policy.js";
import { RunStoppedError } from "../../../src/server/core/errors.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { RepoInvestigation } from "../../../src/server/domain/run/repo-investigation.js";
import { FixFinished, type RunEvent } from "../../../src/server/domain/run/run-events.js";
import { Run } from "../../../src/server/domain/run/run.js";
import type { RepoChanges } from "../../../src/server/fix/repo-changes.js";
import { FixOrchestrator, fixTargets } from "../../../src/server/orchestrator/fix-orchestrator.js";
import { ReadOnlyInvestigationPolicy } from "../../../src/server/orchestrator/session-policy.js";
import { StructuredSessionExecutor } from "../../../src/server/orchestrator/structured-session.js";
import {
  LaneControls,
  type LaneSignals,
  NO_LANES,
  NO_NOTES,
  type UnreadLeadNotes,
} from "../../../src/server/orchestrator/lane-controls.js";
import { FixedClock, type ScriptedTurn, ScriptedSessionRunner, silentLogger } from "../../support/fakes.js";
import { sampleFindings, sampleRca, sampleRequest } from "../../support/samples.js";
import type { RcaReport } from "../../../src/shared/schemas/rca.js";

/** git stand-in: the fix "changed" quote.js. */
const changes: RepoChanges = {
  snapshot: (cwd) => Promise.resolve({ cwd, commit: "base", untracked: new Set() }),
  since: () => Promise.resolve({ diff: "+      qty: line.count,\n", filesChanged: ["src/api/quote.js"] }),
};

const finishedRun = (rca: RcaReport = sampleRca()): Run => {
  const run = new Run("run-1", sampleRequest(), new Date());
  run.startTriage();
  const investigations = [
    new RepoInvestigation("shop-web", "dbg-frontend-debugger", "focus", "/repos/shop-web"),
    new RepoInvestigation("shop-api", "dbg-api-debugger", "focus", "/repos/shop-api"),
  ];
  run.beginInvestigation(investigations);
  for (const inv of investigations) {
    inv.start();
    inv.attachSession(inv.repoId === "shop-web" ? "web-session" : "api-session");
    inv.complete(sampleFindings(inv.repoId, inv.specialist));
  }
  run.beginSynthesis();
  run.succeed(rca);
  return run;
};

describe("fixTargets", () => {
  const withChanges = (changes: RcaReport["fix"]["changes"], overrides: Partial<RcaReport> = {}): RcaReport =>
    sampleRca({ fix: { status: "proposed", changes, verification: [] }, ...overrides });

  it("targets only repos with a code change, never operational or no-change entries", () => {
    const run = finishedRun(
      withChanges([
        { repoId: "shop-web", kind: "code", description: "Rename to qty" },
        { repoId: "shop-api", kind: "none", description: "No code change" },
      ]),
    );
    expect(fixTargets(run).map((inv) => inv.repoId)).toEqual(["shop-web"]);
    const operational = finishedRun(
      withChanges([{ repoId: "shop-api", kind: "operational", description: "Reconnect the VPN" }]),
    );
    expect(() => fixTargets(operational)).toThrow("This RCA proposes no code change to apply.");
  });

  it("refuses an inconclusive or low-confidence RCA, with the reason", () => {
    const code = [{ repoId: "shop-web", kind: "code", description: "Rename to qty" }] as const;
    const inconclusive = withChanges([...code], {
      rootCause: { ...sampleRca().rootCause, kind: "inconclusive" },
    });
    expect(() => fixTargets(finishedRun(inconclusive))).toThrow("The RCA is inconclusive");
    expect(() => fixTargets(finishedRun(withChanges([...code], { confidence: "low" })))).toThrow(
      "Low-confidence RCA",
    );
  });
});

const setup = (
  script: () => ScriptedTurn | Error,
  softBudgetMs = 60_000,
  lanes: LaneSignals = NO_LANES,
  notes: UnreadLeadNotes = NO_NOTES,
) => {
  const runner = new ScriptedSessionRunner(script);
  const events: RunEvent[] = [];
  const bus = new EventBus<RunEvent>(silentLogger());
  bus.subscribe({ notify: (event) => events.push(event) });
  const prompts = new PhasePromptFactory();
  const fixer = new FixOrchestrator({
    structured: new StructuredSessionExecutor(runner, prompts, 0),
    catalog: new AgentCatalog(),
    prompts,
    policy: new ReadOnlyInvestigationPolicy(),
    browser: NO_BROWSER,
    changes,
    events: bus,
    clock: new FixedClock(),
    logger: silentLogger(),
    config: {
      investigationConcurrency: 2,
      sessionLimits: {
        triage: { maxToolCalls: 1, timeoutMs: 1000 },
        repoInvestigation: { maxToolCalls: 1, timeoutMs: 1000 },
        rcaSynthesis: { maxToolCalls: 1, timeoutMs: 1000 },
        fix: { maxToolCalls: 120, timeoutMs: 1000 },
      },
      fixTime: { bashTimeoutMs: 180_000, softBudgetMs },
    },
    lanes,
    notes,
  });
  return { runner, events, fixer };
};

describe("FixOrchestrator", () => {
  it("resumes the repo's own investigation session in that repo, as its specialist", async () => {
    const { runner, fixer } = setup(() => ({
      structuredOutput: {
        repoId: "shop-web",
        outcome: "applied",
        summary: "Send qty.",
        checks: [],
        uiVerification: null,
        machineActions: [],
        rollback: ["git checkout -- src/api/quote.js"],
        risks: [],
        preExistingFailures: [],
        remaining: [],
      },
    }));
    const run = await fixer.execute(finishedRun(), new AbortController().signal);
    const { spec, context } = runner.calls[0] ?? {};
    expect(spec).toMatchObject({
      cwd: "/repos/shop-web",
      agent: "dbg-frontend-debugger",
      resumeSessionId: "web-session",
    });
    expect(spec?.prompt).toContain("You may now edit files");
    // Baseline at HEAD first, bounded; failures from the environment are reported, not chased or waited on.
    expect(spec?.prompt).toContain("Baseline first, before you edit anything.");
    expect(spec?.prompt).toContain("pre-existing environment failure");
    expect(spec?.prompt).toContain("don't chase, bisect or wait on it");
    expect(spec?.prompt).toContain("a service on localhost may be unreachable");
    expect(spec?.prompt).toContain("each Bash command is stopped after 3 minutes");
    // The cap itself: Claude Code clamps any longer timeout the agent asks for.
    expect(spec?.bashTimeoutCapMs).toBe(180_000);
    expect(context?.source).toEqual({ phase: "fix", repoId: "shop-web" });
    expect(context?.limits.maxToolCalls).toBe(120);
    expect(run.rca?.fix.status).toBe("applied");
  });

  it("records a crashed session as failed, with whatever it changed on disk, and keeps the proposal", async () => {
    const { events, fixer } = setup(() => new Error("CLI exited 1"));
    const run = await fixer.execute(finishedRun(), new AbortController().signal);
    expect(run.status).toBe("succeeded");
    expect(run.rca?.fix.status).toBe("proposed");
    expect(run.investigations[0]?.fix).toMatchObject({
      outcome: "failed",
      summary: expect.stringContaining("CLI exited 1") as unknown,
      diff: "+      qty: line.count,\n",
    });
    expect(events.find((e) => e instanceof FixFinished)).toMatchObject({
      outcome: "failed",
      filesChanged: 1,
    });
  });

  it("a fix stopped mid-edit fails with its real diff kept, and asks it to check the Lead's notes", async () => {
    const lanes = new LaneControls();
    const { runner, fixer } = setup(
      () => {
        setTimeout(() => lanes.stop("run-1", "shop-web", "stop"), 0);
        return { structuredOutput: null, hang: true };
      },
      60_000,
      lanes,
    );
    const run = await fixer.execute(finishedRun(), new AbortController().signal);
    expect(run.status).toBe("succeeded");
    expect(runner.calls[0]?.spec.prompt).toContain("call check_lead_messages");
    expect(run.investigations[0]?.fix).toMatchObject({
      outcome: "failed",
      summary: "Stopped by you.",
      diff: "+      qty: line.count,\n",
      filesChanged: ["src/api/quote.js"],
    });
  });

  it("Report now on a fix: it resumes with your unread notes and reports what's left", async () => {
    const lanes = new LaneControls();
    const { runner, fixer } = setup(
      () =>
        runner.calls.length === 1
          ? (setTimeout(() => lanes.stop("run-1", "shop-web", "wrapUp"), 0),
            { structuredOutput: null, hang: true })
          : {
              structuredOutput: {
                repoId: "shop-web",
                outcome: "partial",
                summary: "Renamed; tests not run.",
                checks: [],
                uiVerification: null,
                machineActions: [],
                rollback: ["git checkout -- src/api/quote.js"],
                risks: [],
                preExistingFailures: [],
                remaining: ["Run npm test"],
              },
            },
      60_000,
      lanes,
      { take: () => ["Stop after the rename."] },
    );
    const run = await fixer.execute(finishedRun(), new AbortController().signal);
    const wrap = runner.calls[1]?.spec;
    expect(wrap?.resumeSessionId).toBe("web-session");
    expect(wrap?.prompt).toContain("# The user asked you to report now");
    expect(wrap?.prompt).toContain("- Stop after the rename.");
    expect(run.investigations[0]?.fix).toMatchObject({ outcome: "partial", remaining: ["Run npm test"] });
  });

  it("goes back to succeeded when you stop it, keeping the RCA's proposal", async () => {
    const controller = new AbortController();
    const { fixer } = setup(() => {
      controller.abort(new RunStoppedError("Stopped by the user"));
      return new RunStoppedError("Stopped by the user");
    });
    const run = await fixer.execute(finishedRun(), controller.signal);
    expect(run.status).toBe("succeeded");
    expect(run.rca?.fix.status).toBe("proposed");
  });
});
