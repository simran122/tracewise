import { NO_FIX_MEMORY } from "../../../src/server/memory/fix-memory.js";
import {
  type BrowserPolicy,
  CHROME_TOOLS,
  ClaudeInChromePolicy,
  NO_BROWSER,
} from "../../../src/server/browser/browser-policy.js";
import { Project } from "../../../src/server/domain/project/project.js";
import { describe, expect, it } from "vitest";
import { SPECIALIST_NAMES, type SpecialistName, TRIAGE_AGENT_NAME } from "../../../src/shared/constants.js";
import { AgentCatalog } from "../../../src/server/agents/agent-catalog.js";
import { PhasePromptFactory } from "../../../src/server/agents/phase-prompts.js";
import type { SessionSpec } from "../../../src/server/claude/session-spec.js";
import { RunStoppedError, SessionLimitExceededError } from "../../../src/server/core/errors.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import {
  InvestigationCompleted,
  InvestigationFailed,
  LikelyCauseFound,
  RcaReady,
  type RunEvent,
  RunStatusChanged,
} from "../../../src/server/domain/run/run-events.js";
import type { RunRequest } from "../../../src/server/domain/run/run-request.js";
import type { Run } from "../../../src/server/domain/run/run.js";
import { noSandboxQuestion } from "../../../src/server/orchestrator/sandbox-gate.js";
import { type SourceGate, noSourceCheck } from "../../../src/server/orchestrator/source-gate.js";
import type { SourceHealth } from "../../../src/shared/schemas/source-health.js";
import {
  type EvidenceCurator,
  NO_EVIDENCE,
  NO_SKILLS,
  RunOrchestrator,
  withSkillsUsed,
} from "../../../src/server/orchestrator/run-orchestrator.js";
import type { FindingsDelta } from "../../../src/shared/schemas/rca.js";
import { ReadOnlyInvestigationPolicy } from "../../../src/server/orchestrator/session-policy.js";
import {
  LaneControls,
  type LaneSignals,
  NO_LANES,
  NO_NOTES,
  type UnreadLeadNotes,
} from "../../../src/server/orchestrator/lane-controls.js";
import { StructuredSessionExecutor } from "../../../src/server/orchestrator/structured-session.js";
import {
  FixedClock,
  type ScriptedTurn,
  ScriptedSessionRunner,
  SequentialIds,
  silentLogger,
} from "../../support/fakes.js";
import {
  sampleFindings,
  sampleProject,
  sampleRca,
  sampleRcaNarrative,
  sampleRequest,
  sampleTriagePlan,
} from "../../support/samples.js";

type Script = (spec: SessionSpec, index: number) => ScriptedTurn | Error;

/** The fake answers as whichever specialist the session was started as, like the real CLI. */
const specialistOf = (spec: SessionSpec): SpecialistName =>
  SPECIALIST_NAMES.find((name) => name === spec.agent) ?? "dbg-debugger";

const repoOfSpec = (spec: SessionSpec): string => (spec.cwd === "/repos/shop-web" ? "shop-web" : "shop-api");

/** A cross-check's answer: nothing changed, unless `changes` says what did. */
const delta = (spec: SessionSpec, changes: Partial<FindingsDelta> = {}): FindingsDelta => ({
  repoId: repoOfSpec(spec),
  specialist: specialistOf(spec),
  rootCause: "keep",
  newRootCauseCandidate: null,
  confidence: null,
  note: null,
  evidence: [],
  ruledOut: [],
  openQuestions: [],
  ...changes,
});

const happyScript: Script = (spec) => {
  if (spec.agent === TRIAGE_AGENT_NAME && spec.resumeSessionId === null) {
    return { structuredOutput: sampleTriagePlan(), sessionId: "triage-session" };
  }
  if (spec.agent === TRIAGE_AGENT_NAME) return { structuredOutput: sampleRcaNarrative() };
  // A resumed specialist is the cross-check round: it answers with what changed only.
  if (spec.resumeSessionId !== null) return { structuredOutput: delta(spec) };
  return { structuredOutput: sampleFindings(repoOfSpec(spec), specialistOf(spec)) };
};

const setup = (
  script: Script,
  retries = 2,
  crossCheckRounds = 0,
  browser: BrowserPolicy = NO_BROWSER,
  sourceGate: SourceGate = noSourceCheck,
  ledger: EvidenceCurator = NO_EVIDENCE,
  lanes: LaneSignals = NO_LANES,
  notes: UnreadLeadNotes = NO_NOTES,
) => {
  const runner = new ScriptedSessionRunner(script);
  const events: RunEvent[] = [];
  const bus = new EventBus<RunEvent>(silentLogger());
  bus.subscribe({ notify: (event) => events.push(event) });
  const prompts = new PhasePromptFactory();
  const orchestrator = new RunOrchestrator({
    sandboxGate: noSandboxQuestion,
    sourceGate,
    ledger,
    lanes,
    notes,
    memory: NO_FIX_MEMORY,
    browser,
    skills: NO_SKILLS,
    structured: new StructuredSessionExecutor(runner, prompts, retries),
    catalog: new AgentCatalog(),
    prompts,
    policy: new ReadOnlyInvestigationPolicy(),
    events: bus,
    clock: new FixedClock(),
    ids: new SequentialIds(),
    logger: silentLogger(),
    config: {
      investigationConcurrency: 2,
      crossCheckRounds,
      sessionLimits: {
        triage: { maxToolCalls: 40, timeoutMs: 1000 },
        repoInvestigation: { maxToolCalls: 80, timeoutMs: 1000 },
        rcaSynthesis: { maxToolCalls: 15, timeoutMs: 1000 },
        fix: { maxToolCalls: 120, timeoutMs: 1000 },
      },
    },
  });
  const execute = (request: RunRequest = sampleRequest(), signal = new AbortController().signal) =>
    orchestrator.execute(orchestrator.create(request), signal);
  return { runner, events, execute, orchestrator };
};

const statuses = (events: readonly RunEvent[]): string[] =>
  events.filter((e): e is RunStatusChanged => e instanceof RunStatusChanged).map((e) => e.status);

describe("RunOrchestrator", () => {
  it("gives Claude in Chrome to triage and the frontend specialist only, with the app URLs in their prompts", async () => {
    const withUrls = new Project({
      ...sampleProject().toDto(),
      environments: [
        { kind: "local", access: "readWrite", urls: [{ label: "Web app", url: "http://localhost:5180" }] },
      ],
    });
    const { runner, execute } = setup(happyScript, 2, 0, new ClaudeInChromePolicy(() => true));
    expect((await execute(sampleRequest(withUrls))).status).toBe("succeeded");
    const specs = runner.calls.map((call) => call.spec);
    const byAgent = (agent: string) => specs.filter((s) => s.agent === agent && s.resumeSessionId === null);
    const [triage] = byAgent(TRIAGE_AGENT_NAME);
    const [frontend] = byAgent("dbg-frontend-debugger");
    const [backend] = byAgent("dbg-api-debugger");

    for (const spec of [triage, frontend]) {
      expect(spec?.chrome).toBe(true);
      expect(spec?.agents[spec.agent ?? ""]?.tools).toEqual(expect.arrayContaining([...CHROME_TOOLS]));
      expect(spec?.prompt).toContain("## Browser (Claude in Chrome");
      expect(spec?.prompt).toContain("- Web app: http://localhost:5180");
      expect(spec?.prompt).toContain("Never type passwords");
    }
    expect(backend?.chrome).toBe(false);
    expect(backend?.prompt).not.toContain("## Browser");
    expect(backend?.agents["dbg-api-debugger"]?.tools).not.toContain("mcp__claude-in-chrome__navigate");
  });

  it("runs triage → per-repo investigations in each repo's cwd → RCA synthesis", async () => {
    const { runner, events, execute } = setup(happyScript);
    const run = await execute();

    expect(run.status).toBe("succeeded");
    expect(run.rca?.title).toContain("Cart total");
    expect(statuses(events)).toEqual(["triage", "repoInvestigation", "rcaSynthesis", "succeeded"]);
    expect(events.some((e) => e instanceof RcaReady)).toBe(true);

    const [triage, ...rest] = runner.calls.map((call) => call.spec);
    const synthesis = rest.at(-1);
    const investigations = rest.slice(0, -1);

    expect(triage).toMatchObject({
      cwd: "/repos/shop-web",
      agent: TRIAGE_AGENT_NAME,
      loadAddDirClaudeMd: true,
    });
    expect(triage?.addDirs).toEqual(["/repos/shop-api"]);
    expect(investigations.map((s) => [s.cwd, s.agent])).toEqual(
      expect.arrayContaining([
        ["/repos/shop-web", "dbg-frontend-debugger"],
        ["/repos/shop-api", "dbg-api-debugger"],
      ]),
    );
    expect(synthesis).toMatchObject({ agent: TRIAGE_AGENT_NAME, resumeSessionId: "triage-session" });
    expect(runner.calls.every((call) => call.spec.jsonSchema !== null)).toBe(true);
    expect(runner.calls.every((call) => call.spec.permissionPrompts === "none")).toBe(true);
    // The Bash timeout cap is the fix phase's alone: investigations may run long checks.
    expect(runner.calls.every((call) => call.spec.bashTimeoutCapMs === null)).toBe(true);
  });

  it("asks the same session to correct invalid structured output", async () => {
    let triageAttempts = 0;
    const { runner, execute } = setup((spec, index) => {
      if (spec.agent === TRIAGE_AGENT_NAME && index < 2) {
        triageAttempts++;
        return triageAttempts === 1
          ? {
              structuredOutput: sampleTriagePlan({
                assignments: [{ repoId: "ghost", specialist: "dbg-debugger", focus: "x" }],
              }),
              sessionId: "triage-session",
            }
          : { structuredOutput: sampleTriagePlan(), sessionId: "triage-session" };
      }
      return happyScript(spec, index);
    });
    const run = await execute();

    expect(run.status).toBe("succeeded");
    expect(runner.calls[1]?.spec.resumeSessionId).toBe("triage-session");
    expect(runner.calls[1]?.spec.prompt).toContain('unknown repoId "ghost"');
  });

  it("fails the run when output stays invalid after the allowed corrections", async () => {
    const { execute } = setup(() => ({ structuredOutput: { nope: true } }), 1);
    const run = await execute();
    expect(run.status).toBe("failed");
    expect(run.failure).toContain("stayed invalid");
  });

  it("keeps going when one repo investigation fails and records it as an evidence gap input", async () => {
    const { runner, events, execute } = setup((spec, index) =>
      spec.cwd === "/repos/shop-api" && spec.agent !== TRIAGE_AGENT_NAME
        ? new Error("api session crashed")
        : happyScript(spec, index),
    );
    const run = await execute();

    expect(run.status).toBe("succeeded");
    expect(run.investigation("shop-api").status).toBe("failed");
    expect(events.some((e) => e instanceof InvestigationFailed && e.repoId === "shop-api")).toBe(true);
    expect(runner.calls.at(-1)?.spec.prompt).toContain("shop-api (dbg-api-debugger): api session crashed");
  });

  it("fails the run when every investigation fails", async () => {
    const { execute } = setup((spec, index) =>
      spec.agent === TRIAGE_AGENT_NAME ? happyScript(spec, index) : new Error("down"),
    );
    const run = await execute();
    expect(run.status).toBe("failed");
    expect(run.failure).toContain("Every repository investigation failed");
  });

  it("applies a pinned specialist to every assignment", async () => {
    const { runner, execute } = setup(happyScript);
    const request = { ...sampleRequest(), pinnedSpecialist: "dbg-debugger" as const };
    const run = await execute(request);
    const agents = runner.calls.slice(1, -1).map((call) => call.spec.agent);
    expect(run.status).toBe("succeeded");
    expect(agents).toEqual(["dbg-debugger", "dbg-debugger"]);
  });

  it.each([
    ["stopped", new RunStoppedError("stopped by user")],
    ["timedOut", new SessionLimitExceededError("timeout")],
    ["failed", new Error("unexpected")],
  ])("ends as %s for the matching triage error", async (status, error) => {
    const { events, execute } = setup(() => error);
    const run = await execute();
    expect(run.status).toBe(status);
    expect(statuses(events).at(-1)).toBe(status);
  });

  it("cross-checks through the Lead's brief: each agent resumes its own session and sees only other repos' facts", async () => {
    const { runner, execute } = setup(happyScript, 2, 1);
    const run = await execute();
    expect(run.status).toBe("succeeded");
    expect(run.brief?.toDto().crossChecked).toBe(true);

    const calls = runner.calls.map((call) => call.spec);
    const firstRound = calls.filter(
      (spec) => spec.agent !== TRIAGE_AGENT_NAME && spec.resumeSessionId === null,
    );
    const crossChecks = calls.filter(
      (spec) => spec.agent !== TRIAGE_AGENT_NAME && spec.resumeSessionId !== null,
    );
    expect(firstRound).toHaveLength(2);
    expect(crossChecks).toHaveLength(2);

    // Isolation: the first round never contains another repo's findings.
    for (const spec of firstRound) expect(spec.prompt).not.toContain("Findings for shop-");

    // Cross-check: own session resumed; brief shows the OTHER repo's facts only.
    const webCheck = crossChecks.find((spec) => spec.cwd === "/repos/shop-web");
    const webFirst = firstRound.find((spec) => spec.cwd === "/repos/shop-web");
    const webFirstIndex = runner.calls.findIndex((c) => c.spec === webFirst);
    expect(webCheck?.resumeSessionId).toBe(`session-${webFirstIndex + 1}`);
    expect(webCheck?.prompt).toContain("shop-api:src/file.js:3");
    expect(webCheck?.prompt).not.toContain("shop-web:src/file.js:3");
  });

  it("shows the likely cause right after triage, and each specialist's conclusion as it lands", async () => {
    const { events, execute } = setup(happyScript);
    await execute();
    const likely = events.find((e): e is LikelyCauseFound => e instanceof LikelyCauseFound);
    expect(likely?.cause).toEqual(sampleTriagePlan().likelyCause);
    // Before any specialist starts.
    expect(events.indexOf(likely as RunEvent)).toBeLessThan(
      events.findIndex((e) => e instanceof InvestigationCompleted),
    );
    const conclusions = events
      .filter((e): e is InvestigationCompleted => e instanceof InvestigationCompleted)
      .map((e) => [e.repoId, e.conclusion.rootCause?.location, e.conclusion.confidence]);
    expect(conclusions).toEqual(
      expect.arrayContaining([
        ["shop-web", "shop-web:src/file.js:3", "high"],
        ["shop-api", "shop-api:src/file.js:3", "high"],
      ]),
    );
  });

  it("builds the RCA from the Lead's narrative and the specialists' own evidence", async () => {
    const { execute } = setup(happyScript);
    const run = await execute();
    expect(run.rca?.title).toBe(sampleRcaNarrative().title);
    expect(run.rca?.evidence.map((item) => item.reference).sort()).toEqual([
      "shop-api:src/file.js:3",
      "shop-web:src/file.js:3",
    ]);
  });

  /** Both specialists blame shop-web; shop-api may ask shop-web something. */
  const agreeing =
    (askOtherRepos: string[]): Script =>
    (spec, index) => {
      const base = happyScript(spec, index);
      if (base instanceof Error || spec.agent === TRIAGE_AGENT_NAME || spec.resumeSessionId !== null)
        return base;
      const findings = sampleFindings(
        spec.cwd === "/repos/shop-web" ? "shop-web" : "shop-api",
        specialistOf(spec),
      );
      return {
        ...base,
        structuredOutput: {
          ...findings,
          rootCauseCandidate: { location: "shop-web:src/api/quote.js:6", mechanism: "Sends quantity" },
          openQuestions: ["Should an empty cart return 0 or 400?"],
          askOtherRepos: findings.repoId === "shop-api" ? askOtherRepos : [],
        },
      };
    };

  it("skips the cross-check when the specialists agree and only you can answer what's open", async () => {
    const { runner, execute } = setup(agreeing([]), 2, 1);
    expect((await execute()).status).toBe("succeeded");
    expect(
      runner.calls.filter((c) => c.spec.agent !== TRIAGE_AGENT_NAME && c.spec.resumeSessionId !== null),
    ).toHaveLength(0);
  });

  it("cross-checks when one specialist asks another repo something, and passes the question on", async () => {
    const { runner, execute } = setup(agreeing(["Does the cart send qty or quantity?"]), 2, 1);
    expect((await execute()).status).toBe("succeeded");
    const webCheck = runner.calls.find(
      (c) =>
        c.spec.cwd === "/repos/shop-web" &&
        c.spec.agent !== TRIAGE_AGENT_NAME &&
        c.spec.resumeSessionId !== null,
    );
    expect(webCheck?.spec.prompt).toContain("- shop-api: Does the cart send qty or quantity?");
  });

  it("skips the cross-check when no specialist found a root-cause candidate (nothing in code to reconcile)", async () => {
    const nothingFound: Script = (spec, index) => {
      const base = happyScript(spec, index);
      if (base instanceof Error || spec.agent === TRIAGE_AGENT_NAME || spec.resumeSessionId !== null)
        return base;
      return {
        ...base,
        structuredOutput: {
          ...sampleFindings(repoOfSpec(spec), specialistOf(spec)),
          rootCauseCandidate: null,
        },
      };
    };
    const { runner, execute } = setup(nothingFound, 2, 1);
    expect((await execute()).status).toBe("succeeded");
    expect(
      runner.calls.filter((c) => c.spec.agent !== TRIAGE_AGENT_NAME && c.spec.resumeSessionId !== null),
    ).toHaveLength(0);
  });

  it("merges the cross-check's delta into the findings instead of taking a rewrite", async () => {
    const withDelta: Script = (spec, index) => {
      if (
        spec.agent !== TRIAGE_AGENT_NAME &&
        spec.resumeSessionId !== null &&
        repoOfSpec(spec) === "shop-api"
      )
        return {
          structuredOutput: delta(spec, {
            rootCause: "replace",
            newRootCauseCandidate: { location: "shop-web:src/api/quote.js:6", mechanism: "Sends quantity" },
            confidence: "medium",
            note: "shop-web's request explains the 400 here.",
            evidence: [
              {
                kind: "code",
                source: "shop-web",
                reference: "shop-web:src/api/quote.js:6",
                excerpt: "quantity",
              },
            ],
          }),
        };
      return happyScript(spec, index);
    };
    const { runner, execute } = setup(withDelta, 2, 1);
    const run = await execute();
    expect(run.status).toBe("succeeded");
    const api = run.investigations.find((inv) => inv.repoId === "shop-api")?.findings;
    const original = sampleFindings("shop-api", "dbg-api-debugger");
    expect(api?.rootCauseCandidate?.location).toBe("shop-web:src/api/quote.js:6");
    expect(api?.confidence).toBe("medium");
    expect(api?.summary).toBe(
      `${original.summary}\n\nCross-check: shop-web's request explains the 400 here.`,
    );
    // The earlier evidence stays; the new item is added, not swapped in.
    expect(api?.evidence.map((e) => e.reference)).toEqual([
      ...original.evidence.map((e) => e.reference),
      "shop-web:src/api/quote.js:6",
    ]);
    // "keep" leaves shop-web's findings exactly as they were.
    expect(run.investigations.find((inv) => inv.repoId === "shop-web")?.findings).toEqual(
      sampleFindings("shop-web", "dbg-frontend-debugger"),
    );
    // The round asks for a delta, with its limits, and says not to re-check what's settled.
    const check = runner.calls.find(
      (c) => c.spec.resumeSessionId !== null && c.spec.agent !== TRIAGE_AGENT_NAME,
    );
    expect(check?.spec.prompt).toContain("Return **only what changed**");
    expect(check?.spec.prompt).toContain('"note" at most 400 characters');
    expect(check?.spec.prompt).toContain("Don't re-check hypotheses marked refuted");
  });

  it("puts the evidence ledger's checks into the brief as 'Already checked', never another agent's raw output", async () => {
    const raw = `${"x".repeat(250)}RAW-TAIL-ONLY-IN-THE-FULL-RESULT`;
    const ledger: EvidenceCurator = {
      curate: () => [
        {
          key: "k1",
          source: "orders-db",
          check: 'pg_query {"sql":"SELECT 1"}',
          at: "2026-10-16T09:58:00.000Z",
          // A digest: 200 characters at most, cut before the raw tail.
          result: raw.slice(0, 200),
        },
      ],
    };
    const { runner, execute } = setup(happyScript, 2, 0, NO_BROWSER, noSourceCheck, ledger);
    await execute();
    const specialists = runner.calls.filter((c) => c.spec.agent !== TRIAGE_AGENT_NAME);
    expect(specialists.length).toBeGreaterThan(0);
    for (const call of specialists) {
      expect(call.spec.prompt).toContain("Already checked in this run");
      expect(call.spec.prompt).toContain('- orders-db · pg_query {"sql":"SELECT 1"} · 09:58 UTC · xxx');
      expect(call.spec.prompt).not.toContain("RAW-TAIL-ONLY-IN-THE-FULL-RESULT");
    }
  });

  it("puts the report limits into the investigation and synthesis prompts", async () => {
    const { runner, execute } = setup(happyScript);
    await execute();
    const investigation = runner.calls.find((c) => c.spec.agent !== TRIAGE_AGENT_NAME);
    expect(investigation?.spec.prompt).toContain('"summary" at most\n1200 characters');
    expect(investigation?.spec.prompt).toContain("at most 8 evidence items");
    const synthesis = runner.calls.find(
      (c) => c.spec.agent === TRIAGE_AGENT_NAME && c.spec.resumeSessionId !== null,
    );
    expect(synthesis?.spec.prompt).toContain('"title" at most 160 characters');
    expect(synthesis?.spec.prompt).toContain("most 1500 characters");
  });

  it("skips the cross-check when it is disabled or not needed", async () => {
    const { runner, execute } = setup(happyScript, 2, 0);
    await execute();
    expect(
      runner.calls.filter((c) => c.spec.agent !== TRIAGE_AGENT_NAME && c.spec.resumeSessionId !== null),
    ).toHaveLength(0);
  });
});

describe("stopping one agent (Report now / Stop)", () => {
  /** shop-api works until it's stopped; "report now" resumes it, and it answers with what it has. */
  const stoppable = (lanes: LaneControls, how: "wrapUp" | "stop"): Script => {
    return (spec, index) => {
      const first = happyScript(spec, index);
      if (spec.agent === TRIAGE_AGENT_NAME || repoOfSpec(spec) !== "shop-api") return first;
      if (spec.resumeSessionId === null) {
        setTimeout(() => lanes.stop("id-1", "shop-api", how), 0);
        return { structuredOutput: null, sessionId: "api-session", hang: true };
      }
      return {
        structuredOutput: {
          ...sampleFindings("shop-api", specialistOf(spec)),
          summary: "Partial: multiplies by qty; didn't check the cache.",
          openQuestions: ["Not checked: the quote cache"],
        },
      };
    };
  };

  it("Report now: the agent resumes its own session, reports what it has, and synthesis uses it", async () => {
    const lanes = new LaneControls();
    const notes = { take: () => ["Check the quote cache too."] };
    const { runner, execute } = setup(
      stoppable(lanes, "wrapUp"),
      2,
      0,
      NO_BROWSER,
      noSourceCheck,
      NO_EVIDENCE,
      lanes,
      notes,
    );
    const run = await execute();

    expect(run.status).toBe("succeeded");
    const wrapUp = runner.calls.find((c) => c.spec.prompt.startsWith("# The user asked you to report now"));
    expect(wrapUp?.spec.resumeSessionId).toBe("api-session");
    expect(wrapUp?.spec.prompt).toContain("- Check the quote cache too.");
    expect(wrapUp?.context.limits).toEqual({ maxToolCalls: 1, timeoutMs: 120_000 });
    expect(run.investigation("shop-api").findings?.summary).toContain("Partial:");
    const synthesis = runner.calls.find((c) => c.spec.prompt.includes("# Phase 3 of 3"));
    expect(synthesis?.spec.prompt).toContain("Partial: multiplies by qty");
    expect(run.rca?.openQuestions).toContain("Not checked: the quote cache");
  });

  it("Stop: the agent ends at once, shows under evidence gaps, and the other agents go on", async () => {
    const lanes = new LaneControls();
    const { events, execute } = setup(
      stoppable(lanes, "stop"),
      2,
      0,
      NO_BROWSER,
      noSourceCheck,
      NO_EVIDENCE,
      lanes,
    );
    const run = await execute();

    expect(run.status).toBe("succeeded");
    expect(run.investigation("shop-web").status).toBe("completed");
    expect(run.investigation("shop-api")).toMatchObject({ status: "failed", failure: "Stopped by you" });
    expect(events.find((e) => e instanceof InvestigationFailed)).toMatchObject({ reason: "Stopped by you" });
    expect(
      run.rca?.evidenceGaps.some((gap) => gap.includes("shop-api") && gap.includes("Stopped by you")),
    ).toBe(true);
  });

  it("absorbs each lane into the brief as soon as it finishes, while others still work", async () => {
    const lanes = new LaneControls();
    const seen = { brief: "" };
    let run: Run | null = null;
    const script: Script = (spec, index) => {
      if (
        spec.agent !== TRIAGE_AGENT_NAME &&
        repoOfSpec(spec) === "shop-api" &&
        spec.resumeSessionId === null
      ) {
        setTimeout(() => {
          seen.brief = JSON.stringify(run?.brief?.toDto().facts ?? []);
          lanes.stop(run?.id ?? "", "shop-api", "stop");
        }, 5);
        return { structuredOutput: null, hang: true };
      }
      return happyScript(spec, index);
    };
    const { orchestrator } = setup(script, 2, 0, NO_BROWSER, noSourceCheck, NO_EVIDENCE, lanes);
    run = orchestrator.create(sampleRequest());
    await orchestrator.execute(run, new AbortController().signal);
    expect(seen.brief).toContain('"repoId":"shop-web"');
  });
});

describe("source reachability", () => {
  const unreachable = (overrides: Partial<SourceHealth> = {}): SourceHealth => ({
    sourceId: "parallel-dev",
    name: "Parallel Dev",
    kind: "server",
    state: "unreachable",
    code: "ECONNREFUSED",
    detail: null,
    networkHint: "Needs WireGuard",
    seen: "preflight",
    skipped: true,
    ...overrides,
  });

  it("checks the sources before triage, tells triage which ones are down, and records them as brief facts", async () => {
    const health: SourceHealth[] = [
      unreachable(),
      unreachable({
        sourceId: "cache",
        name: "Cache",
        kind: "redis",
        state: "reachable",
        code: null,
        skipped: false,
      }),
    ];
    const order: string[] = [];
    const gate: SourceGate = {
      check: () => {
        order.push("check");
        return Promise.resolve();
      },
      health: () => health,
    };
    const { runner, execute } = setup(
      (spec, index) => {
        if (index === 0) order.push("triage");
        return happyScript(spec, index);
      },
      2,
      0,
      NO_BROWSER,
      gate,
    );
    const run = await execute();

    expect(order).toEqual(["check", "triage"]);
    const triagePrompt = runner.calls[0]?.spec.prompt ?? "";
    expect(triagePrompt).toContain("Parallel Dev (Server (SSH logs)");
    expect(triagePrompt).toContain("UNREACHABLE (ECONNREFUSED), the user chose to continue without it");
    expect(triagePrompt).toContain("never a symptom to investigate or a root cause");
    expect(triagePrompt).toContain(`Don't assign a specialist to "why can't we connect"`);
    const facts = run.brief?.toDto().facts.map((fact) => fact.statement) ?? [];
    expect(facts).toContain(
      "Server (SSH logs) 'Parallel Dev': unreachable (ECONNREFUSED) at run start; the user continued without it (Needs WireGuard).",
    );
    expect(facts).toContain("Redis 'Cache': reachable at run start (Needs WireGuard).");
    const synthesis = runner.calls.at(-1)?.spec.prompt ?? "";
    expect(synthesis).toContain('set "rootCause.kind" to "inconclusive"');
    expect(synthesis).toContain('start the title with "Inconclusive:"');
    expect(synthesis).toContain("Fix it applies");
  });

  it("puts a source that failed during the run into the brief the next agents see", async () => {
    const health: SourceHealth[] = [];
    const gate: SourceGate = { check: () => Promise.resolve(), health: () => health };
    const { runner, execute } = setup(
      (spec, index) => {
        // While triage runs, a data tool can't reach the cache.
        if (index === 0)
          health.push(
            unreachable({ sourceId: "cache", name: "Cache", kind: "redis", seen: "midRun", skipped: false }),
          );
        return happyScript(spec, index);
      },
      2,
      0,
      NO_BROWSER,
      gate,
    );
    await execute();
    const investigation =
      runner.calls.find(
        (call) => call.spec.cwd === "/repos/shop-web" && call.spec.agent !== TRIAGE_AGENT_NAME,
      )?.spec.prompt ?? "";
    expect(investigation).toContain(
      "Redis 'Cache': unreachable (ECONNREFUSED) during the run (Needs WireGuard).",
    );
  });

  it("gives an agent's 'other' evidence its data source's kind, in the findings and the RCA", async () => {
    const health: SourceHealth[] = [
      unreachable({ sourceId: "cache", name: "Cache", kind: "redis", state: "reachable", code: null }),
      unreachable({ sourceId: "dev-host", state: "reachable", code: null }),
    ];
    const gate: SourceGate = { check: () => Promise.resolve(), health: () => health };
    const fromSources = (spec: SessionSpec) => ({
      ...sampleFindings(repoOfSpec(spec), specialistOf(spec)),
      evidence: [
        {
          kind: "other" as const,
          source: "redis_info stats",
          reference: "rejected_connections",
          excerpt: "0",
          dataSourceId: "cache",
        },
        {
          kind: "other" as const,
          source: "server_diagnose",
          reference: `docker_ps ${repoOfSpec(spec)}`,
          excerpt: "up",
          dataSourceId: "dev-host",
        },
      ],
    });
    const { execute } = setup(
      (spec, index) =>
        spec.agent !== TRIAGE_AGENT_NAME && spec.resumeSessionId === null
          ? { structuredOutput: fromSources(spec) }
          : happyScript(spec, index),
      2,
      0,
      NO_BROWSER,
      gate,
    );
    const run = await execute();
    const kinds = run.investigations.flatMap((inv) => inv.findings?.evidence.map((e) => e.kind) ?? []);
    expect(kinds).toEqual(["cache", "log", "cache", "log"]);
    expect(run.rca?.evidence.filter((e) => e.dataSourceId).map((e) => e.kind)).toEqual([
      "cache",
      "log",
      "log",
    ]);
  });
});

describe("withSkillsUsed", () => {
  it("lists the skills agents used, with the pinned version, under the RCA's Related", () => {
    const rca = withSkillsUsed(
      sampleRca(),
      ["tracewise-skills:systematic-debugging", "tracewise-skills:gone"],
      {
        pinned: (name) =>
          name === "systematic-debugging"
            ? { source: "obra/superpowers", commitSha: "abcdef1234567890" }
            : null,
      },
    );
    expect(rca.related).toEqual([
      "Skill used: systematic-debugging (obra/superpowers@abcdef1)",
      "Skill used: gone",
    ]);
    expect(withSkillsUsed(sampleRca(), [], NO_SKILLS)).toEqual(sampleRca());
  });
});
