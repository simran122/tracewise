import type { z } from "zod";
import { TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import { type FixReport, type RepoFix, fixReportSchema } from "../../shared/schemas/fix.js";
import { type RcaReport, codeChanges, fixBlockReason } from "../../shared/schemas/rca.js";
import type { AgentCatalog } from "../agents/agent-catalog.js";
import type { PhasePromptFactory } from "../agents/phase-prompts.js";
import type { BrowserPolicy } from "../browser/browser-policy.js";
import { ClaudeCommandBuilder } from "../claude/session-spec.js";
import { mapWithConcurrency } from "../core/concurrency.js";
import type { AppConfig } from "../core/config.js";
import { RunStoppedError, ValidationError, errorMessage } from "../core/errors.js";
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
  readonly config: Pick<AppConfig, "sessionLimits" | "investigationConcurrency">;
}

const RUN_SOURCE: EventSource = { phase: "run" };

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
  return `- ${fix.repoId}: ${fix.outcome} (${files}${checks ? `; ${checks}` : ""})`;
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
      `Fix finished (${merged.fix.status}). The RCA now shows the real diffs and checks.\n${fixes.map(outcomeLine).join("\n")}`,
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
    const builder = new ClaudeCommandBuilder(
      investigation.cwd,
      this.deps.prompts.fix(request, investigation, rca, browser),
      request.model,
    )
      .asAgent(specialist, this.deps.catalog.definitions(request.model))
      .additionalDirectories(request.project.siblingRepoPaths(repoId), false)
      .useBrowser(browser?.tools ?? null)
      .resume(sessionId);

    let report: FixReport;
    try {
      const result = await this.deps.structured.execute(
        this.deps.policy.apply(builder, { run, source }).value,
        fixReportSchema,
        this.validator(repoId),
        {
          runId: run.id,
          source,
          limits: this.deps.config.sessionLimits.fix,
          signal,
          onEvent: (event) => {
            this.publish(event);
          },
        },
      );
      report = result.value;
    } catch (error: unknown) {
      if (signal.aborted) throw error instanceof Error ? error : new RunStoppedError("Run was stopped");
      this.deps.logger.warn("Fix session failed", { runId: run.id, repoId, error: errorMessage(error) });
      // The session may have edited files before it failed: the diff below still shows them.
      report = {
        repoId,
        outcome: "failed",
        summary: `The fix session failed: ${errorMessage(error)}`,
        checks: [],
        uiVerification: null,
        machineActions: [],
        rollback: ["Review the diff and revert any change you don't want (git checkout -- <file>)."],
        risks: [],
      };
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
