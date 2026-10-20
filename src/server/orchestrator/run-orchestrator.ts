import type { SandboxGate } from "./sandbox-gate.js";
import type { SourceGate } from "./source-gate.js";
import type { z } from "zod";
import { type RunPhase, type SpecialistName, TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import type { BriefCheck } from "../../shared/schemas/brief.js";
import {
  type EvidenceItem,
  type FindingsDelta,
  type RcaReport,
  type RcaVerdict,
  type RepoFindings,
  type RepoFindingsOutput,
  type TriagePlan,
  findingsDeltaSchema,
  rcaNarrativeSchema,
  rcaVerdictSchema,
  repoFindingsOutputSchema,
  soloRcaOutputSchema,
  triagePlanOutputSchema,
  withSourceKinds,
} from "../../shared/schemas/rca.js";
import { assembleRca } from "../reporting/rca-assembler.js";
import type { AgentCatalog } from "../agents/agent-catalog.js";
import type { PhasePromptFactory } from "../agents/phase-prompts.js";
import { ClaudeCommandBuilder, type SessionSpec } from "../claude/session-spec.js";
import type { SessionContext } from "../claude/session-runner.js";
import { mapWithConcurrency } from "../core/concurrency.js";
import type { AppConfig } from "../core/config.js";
import {
  AgentStoppedError,
  RunStoppedError,
  STOPPED_BY_YOU,
  SessionLimitExceededError,
  errorMessage,
} from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import type { Clock, IdGenerator } from "../core/system.js";
import { RepoInvestigation } from "../domain/run/repo-investigation.js";
import { RunBrief } from "../domain/run/run-brief.js";
import { environmentProfile } from "../environment/environment-profile.js";
import {
  type EventSource,
  InvestigationCompleted,
  InvestigationFailed,
  InvestigationStarted,
  LikelyCauseFound,
  RcaReady,
  type RunEvent,
  RunFailed,
  RunStatusChanged,
  SessionStarted,
  ToolCallRequested,
} from "../domain/run/run-events.js";
import type { RunRequest } from "../domain/run/run-request.js";
import type { PastFixLookup } from "../memory/fix-memory.js";
import type { BrowserPolicy } from "../browser/browser-policy.js";
import { Run } from "../domain/run/run.js";
import type { SessionPolicy } from "./session-policy.js";
import type { StructuredSessionExecutor } from "./structured-session.js";
import { AGENT_WRAP_UP_LIMITS, type LaneSignals, type UnreadLeadNotes, runInLane } from "./lane-controls.js";

export interface RunOrchestratorDeps {
  readonly structured: StructuredSessionExecutor;
  readonly catalog: AgentCatalog;
  readonly prompts: PhasePromptFactory;
  readonly policy: SessionPolicy;
  readonly events: EventPublisher<RunEvent>;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly sandboxGate: SandboxGate;
  /** Pre-flight: the environment's data sources must be reachable, or you choose to go on without them. */
  readonly sourceGate: SourceGate;
  /** Fix memory: triage starts with the top similar past RCAs of the project. */
  readonly memory: PastFixLookup;
  /** Which sessions get a browser (Claude in Chrome on the Mac). */
  readonly browser: BrowserPolicy;
  readonly config: Pick<AppConfig, "sessionLimits" | "investigationConcurrency" | "crossCheckRounds">;
  /** Installed skills, to name the pinned version of each one used under the RCA's "Related". */
  readonly skills: PinnedSkills;
  /** The run's evidence ledger: its checks go into the brief ("Already checked") before each prompt. */
  readonly ledger: EvidenceCurator;
  /** Each agent's own stop ("Report now" / "Stop"), beside the run's. */
  readonly lanes: LaneSignals;
  /** The Lead's notes an agent hadn't read: a "report now" hands them over. */
  readonly notes: UnreadLeadNotes;
}

/** Hands the run's checks so far to the brief (and lets every agent of the run see their digests from then on). */
export interface EvidenceCurator {
  curate(runId: string): BriefCheck[];
}

/** No ledger (the CLI): nothing is ever "already checked". */
export const NO_EVIDENCE: EvidenceCurator = { curate: () => [] };

export interface PinnedSkills {
  pinned(name: string): { readonly source: string; readonly commitSha: string } | null;
}

/**
 * PLAN §10c: the skills agents used (`tracewise-skills:<name>` from their Skill calls), with the exact pinned
 * version, listed under the RCA's "Related" for traceability.
 */
export const withSkillsUsed = (rca: RcaReport, used: readonly string[], skills: PinnedSkills): RcaReport => {
  const lines = used.map((skill) => {
    const name = skill.slice(skill.indexOf(":") + 1);
    const pinned = skills.pinned(name);
    return pinned
      ? `Skill used: ${name} (${pinned.source}@${pinned.commitSha.slice(0, 7)})`
      : `Skill used: ${name}`;
  });
  return lines.length === 0 ? rca : { ...rca, related: [...rca.related, ...lines] };
};

/** No skills installed (the CLI has none). */
export const NO_SKILLS: PinnedSkills = { pinned: () => null };

/**
 * Folds the independent verdict into the RCA. Confirmed: the RCA stands with the verdict attached. Not confirmed:
 * confidence drops to "low" and the doubt is recorded in evidenceGaps, so a shaky RCA is never shown as solid.
 */
export const applyVerdict = (rca: RcaReport, verdict: RcaVerdict): RcaReport =>
  verdict.verified
    ? { ...rca, verification: verdict }
    : {
        ...rca,
        verification: verdict,
        confidence: "low",
        evidenceGaps: [
          `Independent verification did not confirm the root cause: ${verdict.note}`,
          ...rca.evidenceGaps,
        ],
      };

const RUN_SOURCE: EventSource = { phase: "run" };

/**
 * Drives one RCA run through its three phases:
 * triage (project-wide, read-only) → one specialist per repo with cwd = that repo (parallel) → RCA synthesis.
 */
export class RunOrchestrator {
  constructor(private readonly deps: RunOrchestratorDeps) {}

  /** Creates the run immediately so callers can observe it; `execute` does the work. */
  create(request: RunRequest): Run {
    return new Run(this.deps.ids.next(), request, this.deps.clock.now());
  }

  async execute(run: Run, signal: AbortSignal): Promise<Run> {
    try {
      await this.deps.sandboxGate.ask(run, signal);
      await this.deps.sourceGate.check(run, signal);
      // One repo → one investigation session + an independent verify (fast, like a single agent, still verified).
      // Many repos → the Lead fans out to parallel specialists that verify each other, then synthesises.
      const rca =
        run.request.project.repos.length === 1
          ? await this.soloPath(run, signal)
          : await this.fullPath(run, signal);
      this.transition(run, () => {
        run.succeed(rca);
      });
      this.publish(new RcaReady(run.id, this.deps.clock.now(), { phase: "rcaSynthesis" }, rca));
    } catch (error: unknown) {
      this.terminate(run, error);
    }
    return run;
  }

  /** Multi-repo: triage → parallel specialists (+ cross-check) → synthesis. The specialists verify each other. */
  private async fullPath(run: Run, signal: AbortSignal): Promise<RcaReport> {
    const plan = await this.triage(run, signal);
    await this.investigate(run, plan, signal);
    return this.withSkillsUsed(run, await this.synthesize(run, signal));
  }

  /**
   * Single-repo: one session does recon + the full investigation + writes the RCA (no triage/specialist/synthesis
   * split, so no redundant re-reading), then a fresh agent independently verifies the root cause. Faster, still
   * verified. The run state and UI are populated as if it were a one-specialist run.
   */
  private async soloPath(run: Run, signal: AbortSignal): Promise<RcaReport> {
    const { request } = run;
    const project = request.project;
    const repo = project.primaryRepo;
    const specialist: SpecialistName = "dbg-debugger";
    const focus = "Find and explain the reported symptom in this repository.";

    this.transition(run, () => {
      run.startTriage();
    });
    const browser = this.deps.browser.access(request, { phase: "triage" });
    const builder = new ClaudeCommandBuilder(
      repo.localPath,
      this.deps.prompts.soloInvestigation(
        request,
        this.deps.memory.search(project.id, request.problem, { limit: 3, excludeRunId: run.id }),
        browser,
        this.deps.sourceGate.health(run.id),
      ),
      request.model,
    )
      .asAgent(specialist, this.deps.catalog.definitions(request.model))
      .useBrowser(browser?.tools ?? null);

    const source: EventSource = { phase: "repoInvestigation", repoId: repo.id };
    const result = await this.deps.structured.execute(
      this.deps.policy.apply(builder, { run, source }).value,
      soloRcaOutputSchema,
      soloRcaOutputSchema,
      this.context(run, source, signal),
    );
    const solo = result.value;
    const found = solo.rootCause.kind === "found";

    const plan: TriagePlan = {
      summary: solo.summary,
      symptomClass: "unknown",
      assignments: [{ repoId: repo.id, specialist, focus }],
      hypotheses: [solo.rootCause.mechanism],
      evidenceWindow: {},
      initialEvidence: [],
      // An inconclusive RCA has no likely cause to show, only what blocked it.
      likelyCause: found
        ? {
            statement: solo.rootCause.summary,
            location: solo.rootCause.location || null,
            confidence: solo.confidence,
          }
        : null,
    };
    run.recordTriage(plan, result.sessionId);
    run.setBrief(RunBrief.fromTriage(plan, environmentProfile(project, request.environment)));
    this.currentBrief(run);
    if (plan.likelyCause)
      this.publish(
        new LikelyCauseFound(run.id, this.deps.clock.now(), { phase: "triage" }, plan.likelyCause),
      );

    const investigation = new RepoInvestigation(repo.id, specialist, focus, repo.localPath);
    this.transition(run, () => {
      run.beginInvestigation([investigation]);
    });
    investigation.start();
    this.publish(new InvestigationStarted(run.id, this.deps.clock.now(), source, repo.id, specialist, focus));
    const finding: RepoFindings = {
      repoId: repo.id,
      specialist,
      rootCauseCandidate: found
        ? { location: solo.rootCause.location, mechanism: solo.rootCause.mechanism }
        : null,
      confidence: solo.confidence,
      summary: solo.summary,
      evidence: this.classified(run, solo.evidence.slice(0, 25)),
      proposedFix: null,
      ruledOut: solo.ruledOut,
      openQuestions: solo.openQuestions,
      askOtherRepos: [],
    };
    investigation.attachSession(result.sessionId);
    investigation.complete(finding);
    this.publishCompleted(run, source, repo.id, finding);

    this.transition(run, () => {
      run.beginSynthesis();
    });
    const triagePlan = run.triagePlan;
    if (!triagePlan) throw new Error("The triage plan is missing");
    const drafted = this.withSkillsUsed(
      run,
      assembleRca(solo, { triage: triagePlan, findings: [finding], failed: [] }),
    );
    // Nothing to verify when the RCA says it couldn't find the root cause.
    return found ? this.verifyRca(run, drafted, signal) : drafted;
  }

  /** An agent's evidence with "other" replaced by its data source's kind (the run's sources, from the pre-flight). */
  private classified<T extends EvidenceItem>(run: Run, items: readonly T[]): T[] {
    const kinds = new Map(
      this.deps.sourceGate.health(run.id).map((health) => [health.sourceId, health.kind]),
    );
    return withSourceKinds(items, kinds);
  }

  private async triage(run: Run, signal: AbortSignal): Promise<TriagePlan> {
    this.transition(run, () => {
      run.startTriage();
    });
    const { request } = run;
    const project = request.project;
    const primary = project.primaryRepo;
    const browser = this.deps.browser.access(request, { phase: "triage" });
    const builder = new ClaudeCommandBuilder(
      primary.localPath,
      this.deps.prompts.triage(
        request,
        this.deps.memory.search(project.id, request.problem, { limit: 3, excludeRunId: run.id }),
        browser,
        this.deps.sourceGate.health(run.id),
      ),
      request.model,
    )
      .asAgent(TRIAGE_AGENT_NAME, this.deps.catalog.definitions(request.model))
      .additionalDirectories(project.siblingRepoPaths(primary.id), true)
      .useBrowser(browser?.tools ?? null);

    const validator = triagePlanOutputSchema.superRefine((plan, ctx) => {
      plan.assignments.forEach((assignment, index) => {
        if (!project.hasRepo(assignment.repoId)) {
          ctx.addIssue({
            code: "custom",
            path: ["assignments", index, "repoId"],
            message: `unknown repoId "${assignment.repoId}"; use one of: ${project.repos.map((r) => r.id).join(", ")}`,
          });
        }
      });
    });

    const result = await this.deps.structured.execute(
      this.deps.policy.apply(builder, { run, source: { phase: "triage" } }).value,
      triagePlanOutputSchema,
      validator,
      this.context(run, { phase: "triage" }, signal),
    );
    const pinned = this.applyPinnedSpecialist(result.value, request);
    const plan = { ...pinned, initialEvidence: this.classified(run, pinned.initialEvidence) };
    run.recordTriage(plan, result.sessionId);
    run.setBrief(RunBrief.fromTriage(plan, environmentProfile(project, request.environment)));
    this.currentBrief(run);
    // Answer first: the likely cause shows at once; the specialists verify it next.
    if (plan.likelyCause)
      this.publish(
        new LikelyCauseFound(run.id, this.deps.clock.now(), { phase: "triage" }, plan.likelyCause),
      );
    return plan;
  }

  private async investigate(run: Run, plan: TriagePlan, signal: AbortSignal): Promise<void> {
    const project = run.request.project;
    const assignments = [...new Map(plan.assignments.map((a) => [a.repoId, a])).values()];
    const investigations = assignments.map(
      (a) => new RepoInvestigation(a.repoId, a.specialist, a.focus, project.repo(a.repoId).localPath),
    );
    this.transition(run, () => {
      run.beginInvestigation(investigations);
    });

    await mapWithConcurrency(investigations, this.deps.config.investigationConcurrency, (investigation) =>
      this.investigateRepo(run, plan, investigation, signal),
    );

    if (signal.aborted)
      throw signal.reason instanceof Error ? signal.reason : new RunStoppedError("Run was stopped");
    if (investigations.every((investigation) => investigation.status === "failed")) {
      throw new Error("Every repository investigation failed; see the investigation errors for details");
    }

    // Each lane's findings went into the brief as it finished (investigateRepo).
    const brief = this.requireBrief(run);
    const completed = investigations.filter((inv) => inv.findings !== null);
    const findings = completed.flatMap((inv) => (inv.findings ? [inv.findings] : []));
    if (this.deps.config.crossCheckRounds > 0 && brief.needsCrossCheck(findings)) {
      await mapWithConcurrency(completed, this.deps.config.investigationConcurrency, (investigation) =>
        this.crossCheck(run, investigation, signal),
      );
      brief.markCrossChecked();
      for (const inv of completed) if (inv.findings) brief.absorb(inv.findings);
    }
  }

  /**
   * Cross-check: resume the specialist's OWN session with the brief's facts from other repos.
   * Agents stay isolated; only the Lead-curated brief crosses between them.
   */
  private async crossCheck(run: Run, investigation: RepoInvestigation, signal: AbortSignal): Promise<void> {
    const { request } = run;
    const sessionId = investigation.sessionId;
    if (!sessionId) return;
    const source: EventSource = { phase: "repoInvestigation", repoId: investigation.repoId };
    this.publish(
      new InvestigationStarted(
        run.id,
        this.deps.clock.now(),
        source,
        investigation.repoId,
        investigation.specialist,
        "Cross-check against the shared brief",
      ),
    );
    // Questions the other repos' specialists asked this one (their `askOtherRepos`).
    const asked = run.investigations
      .filter((other) => other.repoId !== investigation.repoId)
      .flatMap(
        (other) => other.findings?.askOtherRepos.map((question) => `${other.repoId}: ${question}`) ?? [],
      );
    const builder = new ClaudeCommandBuilder(
      investigation.cwd,
      this.deps.prompts.crossCheck(investigation, this.currentBrief(run), asked),
      request.model,
    )
      .asAgent(investigation.specialist, this.deps.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(investigation.repoId), false)
      .useBrowser(this.deps.browser.access(request, source)?.tools ?? null)
      .resume(sessionId);
    const spec = this.deps.policy.apply(builder, { run, source }).value;
    const validator = this.deltaValidator(investigation);
    try {
      // Only what changed comes back, merged into the findings (not a full rewrite).
      const result = await runInLane(this.deps.lanes, run.id, investigation.repoId, signal, {
        run: (lane) =>
          this.deps.structured.execute(spec, findingsDeltaSchema, validator, this.context(run, source, lane)),
        wrapUp: () => (lane) =>
          this.deps.structured.execute(
            this.wrapUpSpec(spec, sessionId, this.wrapUpPrompt(run, investigation.repoId, "delta")),
            findingsDeltaSchema,
            validator,
            { ...this.context(run, source, lane), limits: AGENT_WRAP_UP_LIMITS },
          ),
      });
      this.publishCompleted(
        run,
        source,
        investigation.repoId,
        investigation.applyDelta({ ...result.value, evidence: this.classified(run, result.value.evidence) }),
      );
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      this.deps.logger.warn("Cross-check failed; keeping the first findings", {
        runId: run.id,
        repoId: investigation.repoId,
        error: errorMessage(error),
      });
      // The lane's cross-check is over either way: its first findings stand.
      if (investigation.findings)
        this.publishCompleted(run, source, investigation.repoId, investigation.findings);
    }
  }

  /** The stopped session resumed with "report now": no tools, only its structured result. */
  private wrapUpSpec(spec: SessionSpec, sessionId: string, prompt: string): SessionSpec {
    return ClaudeCommandBuilder.from(spec).resume(sessionId).withPrompt(prompt).value;
  }

  private wrapUpPrompt(run: Run, repoId: string, result: "findings" | "delta"): string {
    return this.deps.prompts.agentWrapUp(result, this.deps.notes.take(run.id, repoId));
  }

  private findingsValidator(investigation: RepoInvestigation): z.ZodType<RepoFindingsOutput> {
    return repoFindingsOutputSchema.superRefine((findings, ctx) => {
      if (findings.repoId !== investigation.repoId) {
        ctx.addIssue({ code: "custom", path: ["repoId"], message: `must be "${investigation.repoId}"` });
      }
      if (findings.specialist !== investigation.specialist) {
        ctx.addIssue({
          code: "custom",
          path: ["specialist"],
          message: `must be "${investigation.specialist}"`,
        });
      }
    });
  }

  private deltaValidator(investigation: RepoInvestigation): z.ZodType<FindingsDelta> {
    return findingsDeltaSchema.superRefine((delta, ctx) => {
      if (delta.repoId !== investigation.repoId)
        ctx.addIssue({ code: "custom", path: ["repoId"], message: `must be "${investigation.repoId}"` });
      if (delta.specialist !== investigation.specialist)
        ctx.addIssue({
          code: "custom",
          path: ["specialist"],
          message: `must be "${investigation.specialist}"`,
        });
      if (delta.rootCause === "replace" && !delta.newRootCauseCandidate)
        ctx.addIssue({
          code: "custom",
          path: ["newRootCauseCandidate"],
          message: 'required when rootCause is "replace"',
        });
    });
  }

  private requireBrief(run: Run): RunBrief {
    if (!run.brief) throw new Error("The run brief is missing; triage must create it first");
    return run.brief;
  }

  /**
   * The brief with the source-health map and the evidence ledger folded in: sources that went down since the last
   * prompt become facts, and the checks made so far become "Already checked".
   */
  private currentBrief(run: Run): RunBrief {
    const brief = this.requireBrief(run);
    brief.recordSourceHealth(this.deps.sourceGate.health(run.id));
    brief.recordChecks(this.deps.ledger.curate(run.id));
    return brief;
  }

  private async investigateRepo(
    run: Run,
    plan: TriagePlan,
    investigation: RepoInvestigation,
    signal: AbortSignal,
  ): Promise<void> {
    const { request } = run;
    const source: EventSource = { phase: "repoInvestigation", repoId: investigation.repoId };
    investigation.start();
    this.publish(
      new InvestigationStarted(
        run.id,
        this.deps.clock.now(),
        source,
        investigation.repoId,
        investigation.specialist,
        investigation.focus,
      ),
    );

    const browser = this.deps.browser.access(request, source);
    const builder = new ClaudeCommandBuilder(
      investigation.cwd,
      this.deps.prompts.investigation(request, plan, investigation, this.currentBrief(run), browser),
      request.model,
    )
      .asAgent(investigation.specialist, this.deps.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(investigation.repoId), false)
      .useBrowser(browser?.tools ?? null);

    const spec = this.deps.policy.apply(builder, { run, source }).value;
    const validator = this.findingsValidator(investigation);
    try {
      const result = await runInLane(this.deps.lanes, run.id, investigation.repoId, signal, {
        // The session's id is kept as soon as it starts, so "Report now" can resume it mid-investigation.
        run: (lane) =>
          this.deps.structured.execute(
            spec,
            repoFindingsOutputSchema,
            validator,
            this.context(run, source, lane, (id) => {
              investigation.attachSession(id);
            }),
          ),
        wrapUp: () => {
          const sessionId = investigation.sessionId;
          return sessionId
            ? (lane) =>
                this.deps.structured.execute(
                  this.wrapUpSpec(spec, sessionId, this.wrapUpPrompt(run, investigation.repoId, "findings")),
                  repoFindingsOutputSchema,
                  validator,
                  { ...this.context(run, source, lane), limits: AGENT_WRAP_UP_LIMITS },
                )
            : null;
        },
      });
      const findings = { ...result.value, evidence: this.classified(run, result.value.evidence) };
      investigation.attachSession(result.sessionId);
      investigation.complete(findings);
      // Into the brief as soon as this lane is done: the Lead and the chat see it while the others still work.
      this.requireBrief(run).absorb(findings);
      this.publishCompleted(run, source, investigation.repoId, findings);
    } catch (error: unknown) {
      const reason = error instanceof AgentStoppedError ? STOPPED_BY_YOU : errorMessage(error);
      investigation.fail(reason);
      this.publish(
        new InvestigationFailed(run.id, this.deps.clock.now(), source, investigation.repoId, reason),
      );
    }
  }

  private async synthesize(run: Run, signal: AbortSignal): Promise<RcaReport> {
    this.transition(run, () => {
      run.beginSynthesis();
    });
    const { request } = run;
    const triageSessionId = run.triageSessionId;
    if (!triageSessionId) throw new Error("Triage session id is missing");

    const builder = new ClaudeCommandBuilder(
      request.project.primaryRepo.localPath,
      this.deps.prompts.synthesis(request, run.investigations, this.currentBrief(run)),
      request.model,
    )
      .asAgent(TRIAGE_AGENT_NAME, this.deps.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(request.project.primaryRepo.id), true)
      .resume(triageSessionId);

    // The Lead writes the narrative only; evidence, ruled-out, questions and gaps come from the checked findings.
    const result = await this.deps.structured.execute(
      this.deps.policy.apply(builder, { run, source: { phase: "rcaSynthesis" } }).value,
      rcaNarrativeSchema,
      rcaNarrativeSchema,
      this.context(run, { phase: "rcaSynthesis" }, signal),
    );
    const triage = run.triagePlan;
    if (!triage) throw new Error("The triage plan is missing");
    return assembleRca(result.value, {
      triage,
      findings: run.investigations.flatMap((inv) => (inv.findings ? [inv.findings] : [])),
      failed: run.investigations.flatMap((inv) =>
        inv.status === "failed"
          ? [{ repoId: inv.repoId, specialist: inv.specialist, failure: inv.failure ?? "unknown failure" }]
          : [],
      ),
    });
  }

  /**
   * Independent verification: a fresh agent (new session, not resumed) confirms or refutes the RCA's root cause from
   * the code. Confirmed → the RCA stands. Refuted or unsure → confidence drops to low and the doubt is recorded. A
   * failed verify never fails the run: the RCA stays as drafted, just unverified.
   */
  private async verifyRca(run: Run, rca: RcaReport, signal: AbortSignal): Promise<RcaReport> {
    const { request } = run;
    const builder = new ClaudeCommandBuilder(
      request.project.primaryRepo.localPath,
      this.deps.prompts.verify(request, rca),
      request.model,
    )
      .asAgent(TRIAGE_AGENT_NAME, this.deps.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(request.project.primaryRepo.id), true);
    try {
      const result = await this.deps.structured.execute(
        this.deps.policy.apply(builder, { run, source: { phase: "rcaSynthesis" } }).value,
        rcaVerdictSchema,
        rcaVerdictSchema,
        this.context(run, { phase: "rcaSynthesis" }, signal),
      );
      return applyVerdict(rca, result.value);
    } catch (error: unknown) {
      if (signal.aborted) throw error instanceof Error ? error : new RunStoppedError("Run was stopped");
      this.deps.logger.warn("RCA verification could not run", { runId: run.id, error: errorMessage(error) });
      return rca;
    }
  }

  /** A specialist's conclusion goes to the chat as soon as it's in, not only inside the final RCA. */
  private publishCompleted(
    run: Run,
    source: EventSource,
    repoId: string,
    findings: Pick<RepoFindings, "summary" | "rootCauseCandidate" | "confidence">,
  ): void {
    this.publish(
      new InvestigationCompleted(run.id, this.deps.clock.now(), source, repoId, findings.summary, {
        rootCause: findings.rootCauseCandidate,
        confidence: findings.confidence,
      }),
    );
  }

  private withSkillsUsed(run: Run, rca: RcaReport): RcaReport {
    return withSkillsUsed(rca, run.skillsUsed, this.deps.skills);
  }

  private applyPinnedSpecialist(plan: TriagePlan, request: RunRequest): TriagePlan {
    const pinned = request.pinnedSpecialist;
    if (!pinned) return plan;
    return { ...plan, assignments: plan.assignments.map((a) => ({ ...a, specialist: pinned })) };
  }

  private context(
    run: Run,
    source: EventSource,
    signal: AbortSignal,
    /** Told each session id as it starts (a stopped session is resumed by it). */
    onSession: (sessionId: string) => void = () => undefined,
  ): SessionContext {
    const phase: RunPhase = source.phase === "run" ? "triage" : source.phase;
    return {
      runId: run.id,
      source,
      limits: this.deps.config.sessionLimits[phase],
      signal,
      onEvent: (event) => {
        if (event instanceof SessionStarted) onSession(event.sessionId);
        if (event instanceof ToolCallRequested && event.toolName === "Skill") {
          const skill = event.input["skill"];
          if (typeof skill === "string") run.recordSkillUse(skill);
        }
        this.publish(event);
      },
    };
  }

  private terminate(run: Run, error: unknown): void {
    if (run.isTerminal) return;
    const reason = errorMessage(error);
    const end = (): void => {
      if (error instanceof RunStoppedError) run.stop();
      else if (error instanceof SessionLimitExceededError && error.limit === "timeout") run.timeOut();
      else run.fail(reason);
    };
    this.transition(run, end);
    this.publish(new RunFailed(run.id, this.deps.clock.now(), RUN_SOURCE, reason));
    this.deps.logger.error("Run ended without RCA", { runId: run.id, status: run.status, reason });
  }

  private transition(run: Run, change: () => void): void {
    change();
    this.publish(new RunStatusChanged(run.id, this.deps.clock.now(), RUN_SOURCE, run.status));
  }

  private publish(event: RunEvent): void {
    this.deps.events.publish(event);
  }
}
