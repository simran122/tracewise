import type { RunDetail } from "../../shared/schemas/api.js";
import { jiraKeySchema } from "../../shared/schemas/jira.js";
import { JIRA_STATUS_ON_RUN_START, JIRA_STATUS_ON_RUN_SUCCESS } from "../../shared/constants.js";
import type { JiraDraftPurpose } from "../../shared/schemas/jira-actions.js";
import type { RcaReport } from "../../shared/schemas/rca.js";
import type { Observer } from "../core/event-bus.js";
import { RcaReady, type RunEvent, RunStatusChanged } from "../domain/run/run-events.js";
import type { RunStatus } from "../domain/run/run-state.js";
import type { JiraDrafts } from "./jira-drafts.js";

export interface JiraDraftObserverDeps {
  readonly drafts: Pick<JiraDrafts, "draft" | "hasDrafted">;
  /** The run as stored (trigger kind and reference). */
  readonly runs: { get(runId: string): RunDetail | null };
  readonly renderComment: (report: RcaReport) => string;
}

/** Which run status change drafts which move. */
const TRANSITION_ON: Partial<
  Record<RunStatus, { readonly purpose: JiraDraftPurpose; readonly toStatus: string; readonly why: string }>
> = {
  triage: { purpose: "runStarted", toStatus: JIRA_STATUS_ON_RUN_START, why: "the run started" },
  succeeded: { purpose: "runSucceeded", toStatus: JIRA_STATUS_ON_RUN_SUCCESS, why: "the run succeeded" },
};

/**
 * Observer (PLAN §6): drafts Jira updates for a run started from a Jira ticket — a status move when the run starts
 * (In Progress) and when it succeeds (In Review), and the RCA as a comment when it's ready. Each draft waits for
 * your Approve; this never writes. Once per run per purpose, so "Fix it" (which succeeds again) doesn't re-draft.
 */
export class JiraDraftObserver implements Observer<RunEvent> {
  private readonly reactions: ReadonlyMap<
    abstract new (...args: never[]) => RunEvent,
    (event: RunEvent, issueKey: string) => void
  >;

  constructor(private readonly deps: JiraDraftObserverDeps) {
    this.reactions = new Map<
      abstract new (...args: never[]) => RunEvent,
      (event: RunEvent, key: string) => void
    >([
      [
        RunStatusChanged,
        (event, key) => {
          if (event instanceof RunStatusChanged) this.draftTransition(event, key);
        },
      ],
      [
        RcaReady,
        (event, key) => {
          if (event instanceof RcaReady) this.draftComment(event, key);
        },
      ],
    ]);
  }

  notify(event: RunEvent): void {
    const react = [...this.reactions].find(([type]) => event instanceof type)?.[1];
    if (!react) return;
    const key = this.jiraKeyOf(event.runId);
    if (key !== null) react(event, key);
  }

  private draftTransition(event: RunStatusChanged, issueKey: string): void {
    const on = TRANSITION_ON[event.status];
    if (!on || this.deps.drafts.hasDrafted(event.runId, on.purpose)) return;
    this.deps.drafts.draft({
      runId: event.runId,
      purpose: on.purpose,
      reason: `Move ${issueKey} to ${on.toStatus}: ${on.why}.`,
      draft: { kind: "jiraTransition", payload: { issueKey, toStatus: on.toStatus } },
    });
  }

  private draftComment(event: RcaReady, issueKey: string): void {
    if (this.deps.drafts.hasDrafted(event.runId, "rcaComment")) return;
    this.deps.drafts.draft({
      runId: event.runId,
      purpose: "rcaComment",
      reason: `Post the RCA as a comment on ${issueKey}.`,
      draft: { kind: "jiraComment", payload: { issueKey, body: this.deps.renderComment(event.report) } },
    });
  }

  /** The ticket key of a Jira-triggered run; null for every other run. */
  private jiraKeyOf(runId: string): string | null {
    const run = this.deps.runs.get(runId);
    if (run?.trigger !== "jira") return null;
    const key = jiraKeySchema.safeParse(run.triggerReference);
    return key.success ? key.data : null;
  }
}
