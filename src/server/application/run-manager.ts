import { NotFoundError, RunStoppedError, ValidationError, errorMessage } from "../core/errors.js";
import type { EventPublisher, Observer } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import type { Clock } from "../core/system.js";
import {
  ApprovalRequested,
  ApprovalResolved,
  InvestigationCompleted,
  InvestigationFailed,
  FixFinished,
  FixStarted,
  InvestigationStarted,
  RcaReady,
  type RunEvent,
  RunStatusChanged,
} from "../domain/run/run-events.js";
import type { RunRequest } from "../domain/run/run-request.js";
import type { Run } from "../domain/run/run.js";
import type { FixOrchestrator } from "../orchestrator/fix-orchestrator.js";
import type { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import type { ApprovalBroker } from "../permissions/approval-broker.js";
import type { RunStore } from "../persistence/stores.js";
import type { ActiveRunLookup } from "./lead-channel.js";

interface ActiveRun {
  readonly run: Run;
  readonly controller: AbortController;
  readonly done: Promise<Run>;
}

const RUN_SOURCE = { phase: "run" } as const;

/**
 * Owns the lifecycle of live runs: starts them in the background, stops them, pauses them while approvals are
 * pending, persists snapshots, and cleans up tokens, workspaces, and approvals when they end.
 * It is an Observer of the event bus.
 */
export class RunManager implements Observer<RunEvent>, ActiveRunLookup {
  private readonly active = new Map<string, ActiveRun>();
  private readonly reactions: ReadonlyMap<
    abstract new (...args: never[]) => RunEvent,
    (run: Run, event: RunEvent) => void
  >;

  constructor(
    private readonly orchestrator: RunOrchestrator,
    private readonly fixer: FixOrchestrator,
    private readonly store: RunStore,
    private readonly approvals: ApprovalBroker,
    /** Per-run resources to release when a run ends: session tokens, workspaces, Lead inboxes. */
    private readonly cleanups: readonly ((runId: string) => void)[],
    private readonly events: EventPublisher<RunEvent>,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {
    const persist = (run: Run): void => {
      this.store.save(run);
    };
    this.reactions = new Map<
      abstract new (...args: never[]) => RunEvent,
      (run: Run, event: RunEvent) => void
    >([
      [RunStatusChanged, persist],
      [InvestigationStarted, persist],
      [InvestigationCompleted, persist],
      [InvestigationFailed, persist],
      [RcaReady, persist],
      [FixStarted, persist],
      [FixFinished, persist],
      [
        ApprovalRequested,
        (run) => {
          this.suspendForApproval(run);
        },
      ],
      [
        ApprovalResolved,
        (run) => {
          this.resumeAfterApproval(run);
        },
      ],
    ]);
  }

  start(request: RunRequest): Run {
    this.assertNoConflictingWriter(request);
    const run = this.orchestrator.create(request);
    this.store.save(run);
    return this.launch(run, (signal) => this.orchestrator.execute(run, signal));
  }

  /** "Fix it" on a finished run (restored from the store): it's live again until the fix phase ends. */
  startFix(run: Run): Run {
    if (this.active.has(run.id)) throw new ValidationError(`Run ${run.id} is still running.`);
    if (run.status !== "succeeded")
      throw new ValidationError(`Only a run with an RCA can be fixed (it is ${run.status}).`);
    this.assertNoConflictingWriter(run.request);
    return this.launch(run, (signal) => this.fixer.execute(run, signal));
  }

  private launch(run: Run, work: (signal: AbortSignal) => Promise<Run>): Run {
    const controller = new AbortController();
    // Execution starts after the run is registered, so the first events it publishes already find it here.
    const done = Promise.resolve()
      .then(() => work(controller.signal))
      .catch((error: unknown) => {
        this.logger.error("Run crashed", { runId: run.id, error: errorMessage(error) });
        return run;
      })
      .finally(() => {
        this.finish(run);
      });
    this.active.set(run.id, { run, controller, done });
    return run;
  }

  stop(runId: string): void {
    const entry = this.active.get(runId);
    if (!entry) throw new NotFoundError(`Run ${runId} is not running`);
    this.approvals.expireRun(runId, "The run was stopped.");
    entry.controller.abort(new RunStoppedError("Stopped by the user"));
  }

  /** For tests and graceful shutdown. */
  async settled(runId: string): Promise<Run> {
    const entry = this.active.get(runId);
    if (!entry) throw new NotFoundError(`Run ${runId} is not running`);
    return entry.done;
  }

  activeRun(runId: string): { readonly run: Run; readonly signal: AbortSignal } | null {
    const entry = this.active.get(runId);
    return entry ? { run: entry.run, signal: entry.controller.signal } : null;
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  async stopAll(): Promise<void> {
    const entries = [...this.active.values()];
    for (const entry of entries) this.stop(entry.run.id);
    await Promise.all(entries.map((entry) => entry.done));
  }

  notify(event: RunEvent): void {
    const entry = this.active.get(event.runId);
    if (!entry) return;
    for (const [type, react] of this.reactions) {
      if (event instanceof type) react(entry.run, event);
    }
  }

  /** Runs are independent teams, but two runs that may edit must not work in the same repo at once. */
  private assertNoConflictingWriter(request: RunRequest): void {
    const paths = new Set(request.project.repos.map((repo) => repo.localPath));
    for (const { run } of this.active.values()) {
      const shared = run.request.project.repos.find((repo) => paths.has(repo.localPath));
      if (shared) {
        throw new ValidationError(
          `Run ${run.id} can already edit ${shared.id}. Wait for it to finish, or stop it.`,
        );
      }
    }
  }

  private suspendForApproval(run: Run): void {
    // Auto mode's approvals are decided on the spot: nothing to wait for.
    if (run.isTerminal || run.status === "awaitingApproval" || this.approvals.pendingCount(run.id) === 0)
      return;
    run.awaitApproval();
    this.events.publish(new RunStatusChanged(run.id, this.clock.now(), RUN_SOURCE, run.status));
  }

  private resumeAfterApproval(run: Run): void {
    if (run.status !== "awaitingApproval" || this.approvals.pendingCount(run.id) > 0) return;
    run.resume();
    this.events.publish(new RunStatusChanged(run.id, this.clock.now(), RUN_SOURCE, run.status));
  }

  private finish(run: Run): void {
    this.approvals.expireRun(run.id, "The run ended.");
    for (const cleanup of this.cleanups) cleanup(run.id);
    this.store.save(run);
    this.active.delete(run.id);
  }
}
