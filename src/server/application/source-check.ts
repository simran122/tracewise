import type { EnvironmentKind } from "../../shared/constants.js";
import type {
  SourceCheckAction,
  SourceCheckOutcome,
  SourceHealth,
} from "../../shared/schemas/source-health.js";
import { ValidationError } from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Clock } from "../core/system.js";
import type { SourceHealthLog } from "../data/source-health.js";
import {
  type RunEvent,
  RunStatusChanged,
  SourceCheckAnswered,
  SourceCheckRequested,
} from "../domain/run/run-events.js";
import type { Run } from "../domain/run/run.js";
import type { SourceGate } from "../orchestrator/source-gate.js";

/** Tests every data source of an environment (the connection testers, each within a short timeout). */
export interface SourceProbe {
  health(projectId: string, environment: EnvironmentKind, timeoutMs: number): Promise<SourceHealth[]>;
}

export interface SourceCheckTimings {
  /** How long one source's pre-flight test may take. */
  readonly probeTimeoutMs: number;
  /** Auto mode: how long the question waits before the run goes on without the unreachable sources. */
  readonly autoContinueMs: number;
}

interface Waiting {
  readonly run: Run;
  unreachable: readonly SourceHealth[];
  readonly autoContinueAt: Date | null;
  retrying: boolean;
  readonly resolve: () => void;
  readonly timer: NodeJS.Timeout | null;
}

const RUN_SOURCE = { phase: "run" } as const;

/**
 * Holds a run at "Can't reach: …" until you Retry (tests again; goes on once everything answers) or Continue without
 * the unreachable sources. It asks in Auto mode too: reachability is a precondition, not an approval; there the run
 * goes on without them after a timeout and says so. A source failing later in the run never pauses it.
 */
export class SourceCheckBroker implements SourceGate {
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly probe: SourceProbe,
    private readonly log: SourceHealthLog,
    private readonly events: EventPublisher<RunEvent>,
    private readonly clock: Clock,
    private readonly timings: SourceCheckTimings,
  ) {}

  health(runId: string): readonly SourceHealth[] {
    return this.log.entries(runId);
  }

  async check(run: Run, signal: AbortSignal): Promise<void> {
    const unreachable = await this.test(run);
    if (unreachable.length === 0 || signal.aborted) return;
    run.requestSourceCheck();
    this.events.publish(new RunStatusChanged(run.id, this.clock.now(), RUN_SOURCE, run.status));
    const autoContinueAt =
      run.request.mode === "auto" ? new Date(this.clock.now().getTime() + this.timings.autoContinueMs) : null;
    this.events.publish(
      new SourceCheckRequested(run.id, this.clock.now(), RUN_SOURCE, unreachable, autoContinueAt),
    );
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.waiting.get(run.id);
        if (entry?.timer) clearTimeout(entry.timer);
        this.waiting.delete(run.id);
        reject(signal.reason instanceof Error ? signal.reason : new Error("Run stopped"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = autoContinueAt
        ? setTimeout(() => {
            this.finish(run.id, "timedOut");
          }, this.timings.autoContinueMs)
        : null;
      timer?.unref();
      this.waiting.set(run.id, {
        run,
        unreachable,
        autoContinueAt,
        retrying: false,
        timer,
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      });
    });
  }

  isWaiting(runId: string): boolean {
    return this.waiting.has(runId);
  }

  /** Your answer: Retry tests again (and asks again if something is still down); Continue goes on without them. */
  async answer(runId: string, action: SourceCheckAction): Promise<void> {
    const entry = this.waiting.get(runId);
    if (!entry) throw new ValidationError(`Run ${runId} isn't waiting for its data sources`);
    if (entry.retrying) throw new ValidationError("Already testing the sources again.");
    await this.actions[action](entry);
  }

  /** Each answer's handler (lookup map). */
  private readonly actions: Readonly<Record<SourceCheckAction, (entry: Waiting) => Promise<void>>> = {
    continue: (entry) => {
      this.finish(entry.run.id, "continued");
      return Promise.resolve();
    },
    retry: async (entry) => {
      entry.retrying = true;
      const unreachable = await this.test(entry.run).finally(() => {
        entry.retrying = false;
      });
      // The run may have stopped, or Auto's wait ended, while the sources were tested.
      if (this.waiting.get(entry.run.id) !== entry) return;
      if (unreachable.length === 0) {
        this.finish(entry.run.id, "reachable");
        return;
      }
      entry.unreachable = unreachable;
      this.events.publish(
        new SourceCheckRequested(
          entry.run.id,
          this.clock.now(),
          RUN_SOURCE,
          unreachable,
          entry.autoContinueAt,
        ),
      );
    },
  };

  /** Tests the run's sources and records each result in its source-health map; returns the unreachable ones. */
  private async test(run: Run): Promise<SourceHealth[]> {
    const { project, environment } = run.request;
    const entries = await this.probe.health(project.id, environment, this.timings.probeTimeoutMs);
    for (const entry of entries) this.log.record(run.id, entry);
    return entries.filter((entry) => entry.state === "unreachable");
  }

  private finish(runId: string, outcome: SourceCheckOutcome): void {
    const entry = this.waiting.get(runId);
    if (!entry) return;
    this.waiting.delete(runId);
    if (entry.timer) clearTimeout(entry.timer);
    const skipped = outcome === "reachable" ? [] : entry.unreachable;
    for (const source of skipped) this.log.record(runId, { ...source, skipped: true });
    this.events.publish(
      new SourceCheckAnswered(
        runId,
        this.clock.now(),
        RUN_SOURCE,
        outcome,
        skipped.map((source) => source.sourceId),
      ),
    );
    entry.resolve();
  }
}
