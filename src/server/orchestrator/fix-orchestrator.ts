import type { z } from "zod";
import { TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import {
  FIX_OUTCOME_LABEL,
  type FixReport,
  type RepoFix,
  fixOutcomeCounts,
  fixReportSchema,
} from "../../shared/schemas/fix.js";
import { type RcaReport, codeChanges, fixBlockReason } from "../../shared/schemas/rca.js";
import type { AgentCatalog } from "../agents/agent-catalog.js";
import type { PhasePromptFactory } from "../agents/phase-prompts.js";
import type { BrowserPolicy } from "../browser/browser-policy.js";
import { ClaudeCommandBuilder } from "../claude/session-spec.js";
import { mapWithConcurrency } from "../core/concurrency.js";
import type { AppConfig, SessionLimits } from "../core/config.js";
import {
  AgentStoppedError,
  RunStoppedError,
  STOPPED_BY_YOU,
  SessionLimitExceededError,
  ValidationError,
  errorMessage,
} from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import type { Clock } from "../core/system.js";
import type { RepoInvestigation } from "../domain/run/repo-investigation.js";
import {
  AgentMessageSent,
  type EventSource,
  FixFinished,
  FixStarted,
  RcaReady,
  type RunEvent,
  RunStatusChanged,
} from "../domain/run/run-events.js";
import type { Run } from "../domain/run/run.js";
import { mergeFixes } from "../fix/merge-fixes.js";
import type { RepoChanges } from "../fix/repo-changes.js";
import type { SessionPolicy } from "./session-policy.js";
import type { StructuredSessionExecutor } from "./structured-session.js";
import { AGENT_WRAP_UP_LIMITS, type LaneSignals, type UnreadLeadNotes, runInLane } from "./lane-controls.js";

export interface FixOrchestratorDeps {
  readonly structured: StructuredSessionExecutor;
  readonly catalog: AgentCatalog;
  readonly prompts: PhasePromptFactory;
  readonly policy: SessionPolicy;
  readonly browser: BrowserPolicy;
  readonly changes: RepoChanges;
  readonly events: EventPublisher<RunEvent>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly config: Pick<AppConfig, "sessionLimits" | "investigationConcurrency" | "fixTime">;
  /** Each fix agent's own stop ("Report now" / "Stop"), beside the run's. */
  readonly lanes: LaneSignals;
  /** The Lead's notes a fix agent hadn't read: a "report now" hands them over. */
  readonly notes: UnreadLeadNotes;
}

const RUN_SOURCE: EventSource = { phase: "run" };

/** The wrap-up after the soft budget: only the FixReport (its StructuredOutput call), within 3 minutes. */
const FIX_WRAP_UP_LIMITS: SessionLimits = { maxToolCalls: 1, timeoutMs: 3 * 60_000 };

/**
 * The repos a "Fix it" works on: each one the RCA proposes a **code** change for (never operational or "no change"
 * entries), whose investigation finished with a session to resume (the fix agent keeps everything it found).
 * Throws when there's nothing to fix, or when the RCA is inconclusive or low-confidence.
 */
export const fixTargets = (run: Run): RepoInvestigation[] => {
  const rca = run.rca;
  if (!rca) throw new ValidationError("This run has no RCA to fix from.");
  const blocked = fixBlockReason(rca);
  if (blocked) throw new ValidationError(blocked);
  const proposed = new Set(codeChanges(rca).map((change) => change.repoId));
  const targets = run.investigations.filter(
    (inv) => proposed.has(inv.repoId) && inv.status === "completed" && inv.sessionId !== null,
  );
  if (targets.length === 0) throw new ValidationError("This RCA proposes no code change to apply.");
  return targets;
};

/** One line per repo for the Lead's message to you. */
const outcomeLine = (fix: RepoFix): string => {
  const checks = fix.checks.map((c) => `${c.command} ${c.passed ? "✓" : "✗"}`).join(", ");
  const files = fix.filesChanged.length === 1 ? "1 file" : `${String(fix.filesChanged.length)} files`;
  const left = fix.remaining.length > 0 ? `; ${String(fix.remaining.length)} left to do` : "";
  return `- ${fix.repoId}: ${FIX_OUTCOME_LABEL[fix.outcome]} (${files}${checks ? `; ${checks}` : ""}${left})`;
};

/**
 * "Fix it" (PLAN §10d): each target repo's specialist resumes its own investigation session in that repo, applies
 * the RCA's change, and runs the repo's own checks. Edits go through the permission chain like any other action
 * (Manual asks, Auto doesn't). The diff comes from git, the reports are merged into the RCA in code, and the Lead
 * tells you what happened.
 */
export class FixOrchestrator {
  constructor(private readonly deps: FixOrchestratorDeps) {}

  async execute(run: Run, signal: AbortSignal): Promise<Run> {
    const targets = fixTargets(run);
    const rca = run.rca;
    if (!rca) return run;
    this.transition(run, () => {
      run.beginFix();
    });
    const fixes: RepoFix[] = [];
    try {
      await mapWithConcurrency(targets, this.deps.config.investigationConcurrency, async (investigation) => {
        const fix = await this.fixRepo(run, rca, investigation, signal);
        if (fix) fixes.push(fix);
      });
    } catch (error: unknown) {
      // Stopped (or something unexpected): repos that finished keep their fix reports, the RCA keeps its proposal,
      // and the run is back to succeeded.
      const reason = signal.aborted ? "You stopped the fix." : `The fix stopped: ${errorMessage(error)}`;
      if (!signal.aborted)
        this.deps.logger.error("Fix phase crashed", { runId: run.id, error: errorMessage(error) });
      this.transition(run, () => {
        run.stop();
      });
      this.tell(run, `${reason} The RCA still shows the proposed change.`);
      return run;
    }
    const merged = mergeFixes(rca, fixes);
    this.transition(run, () => {
      run.finishFix(merged);
    });
    this.publish(new RcaReady(run.id, this.deps.clock.now(), RUN_SOURCE, merged));
    this.tell(
      run,
      `Fix finished: ${fixOutcomeCounts(fixes.map((fix) => fix.outcome))}. The RCA now shows the real diffs and checks.\n${fixes.map(outcomeLine).join("\n")}`,
    );
    return run;
  }

  /** The Lead's message to you in the run's chat. */
  private tell(run: Run, text: string): void {
    this.publish(
      new AgentMessageSent(
        run.id,
        this.deps.clock.now(),
        RUN_SOURCE,
        { role: "lead", agent: TRIAGE_AGENT_NAME, repoId: null },
        { role: "user", agent: "you", repoId: null },
        text,
      ),
    );
  }

  private async fixRepo(
    run: Run,
    rca: RcaReport,
    investigation: RepoInvestigation,
    signal: AbortSignal,
  ): Promise<RepoFix | null> {
    const { request } = run;
    const { repoId, specialist, sessionId } = investigation;
    if (!sessionId) return null;
    const source: EventSource = { phase: "fix", repoId };
    this.publish(new FixStarted(run.id, this.deps.clock.now(), source, repoId, specialist));
    const baseline = await this.deps.changes.snapshot(investigation.cwd);
    const browser = this.deps.browser.access(request, source);
    const { fixTime } = this.deps.config;
    const builder = new ClaudeCommandBuilder(
      investigation.cwd,
      this.deps.prompts.fix(request, investigation, rca, fixTime, browser),
      request.model,
    )
      .asAgent(specialist, this.deps.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(repoId), false)
      .useBrowser(browser?.tools ?? null)
      .capBashTimeout(fixTime.bashTimeoutMs)
      .resume(sessionId);
    const spec = this.deps.policy.apply(builder, { run, source }).value;
    const session = (prompt: string, limits: SessionLimits, sessionSignal: AbortSignal): Promise<FixReport> =>
      this.deps.structured
        .execute(
          ClaudeCommandBuilder.from(spec).withPrompt(prompt).value,
          fixReportSchema,
          this.validator(repoId),
          {
            runId: run.id,
            source,
            limits,
            signal: sessionSignal,
            onEvent: (event) => {
              this.publish(event);
            },
          },
        )
        .then((result) => result.value);

    // The soft budget: when it's reached, the session is stopped and resumed once to report what's done and left.
    const budget = new AbortController();
    const timer = setTimeout(() => {
      budget.abort(new SessionLimitExceededError("timeout"));
    }, fixTime.softBudgetMs);
    let report: FixReport;
    try {
      report = await runInLane(this.deps.lanes, run.id, repoId, signal, {
        run: (lane) =>
          session(
            spec.prompt,
            this.deps.config.sessionLimits.fix,
            AbortSignal.any([lane, budget.signal]),
          ).catch((error: unknown) => {
            if (!budget.signal.aborted || lane.aborted) throw error;
            this.deps.logger.info("Fix reached its soft budget; asking it to wrap up", {
              runId: run.id,
              repoId,
            });
            // A resume of the same session id (Claude Code keeps it on --resume): it keeps everything it did.
            return session(this.deps.prompts.fixWrapUp(fixTime), FIX_WRAP_UP_LIMITS, lane);
          }),
        // "Report now" from you (or the Lead on your request): the same resume, with your reason.
        wrapUp: () => (lane) =>
          session(
            this.deps.prompts.agentWrapUp("fix", this.deps.notes.take(run.id, repoId)),
            AGENT_WRAP_UP_LIMITS,
            lane,
          ),
      });
    } catch (error: unknown) {
      if (signal.aborted) throw error instanceof Error ? error : new RunStoppedError("Run was stopped");
      const stopped = error instanceof AgentStoppedError;
      if (!stopped)
        this.deps.logger.warn("Fix session failed", { runId: run.id, repoId, error: errorMessage(error) });
      // The session may have edited files before it failed or was stopped: the diff below still shows them.
      report = {
        repoId,
        outcome: "failed",
        summary: stopped ? `${STOPPED_BY_YOU}.` : `The fix session failed: ${errorMessage(error)}`,
        checks: [],
        uiVerification: null,
        machineActions: [],
        rollback: ["Review the diff and revert any change you don't want (git checkout -- <file>)."],
        risks: [],
        preExistingFailures: [],
        remaining: [],
      };
    } finally {
      clearTimeout(timer);
    }
    const changed = await this.deps.changes.since(baseline);
    const fix: RepoFix = {
      ...report,
      diff: changed.diff,
      filesChanged: [...changed.filesChanged],
      finishedAt: this.deps.clock.now().toISOString(),
    };
    investigation.recordFix(fix);
    this.publish(
      new FixFinished(
        run.id,
        this.deps.clock.now(),
        source,
        repoId,
        fix.outcome,
        fix.summary,
        fix.filesChanged.length,
      ),
    );
    return fix;
  }

  private validator(repoId: string): z.ZodType<FixReport> {
    return fixReportSchema.superRefine((report, ctx) => {
      if (report.repoId !== repoId)
        ctx.addIssue({ code: "custom", path: ["repoId"], message: `must be "${repoId}"` });
    });
  }

  private transition(run: Run, change: () => void): void {
    change();
    this.publish(new RunStatusChanged(run.id, this.deps.clock.now(), RUN_SOURCE, run.status));
  }

  private publish(event: RunEvent): void {
    this.deps.events.publish(event);
  }
}
