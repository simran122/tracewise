import type { SourceHealth } from "../../shared/schemas/source-health.js";
import type { Run } from "../domain/run/run.js";

/**
 * Source reachability is a precondition (P4d run 97dbc07c): before triage every data source of the run's
 * environment is tested; an unreachable one pauses the run until you Retry or Continue without it.
 */
export interface SourceGate {
  check(run: Run, signal: AbortSignal): Promise<void>;
  /** The run's source-health map so far: the pre-flight, plus sources that failed later in the run. */
  health(runId: string): readonly SourceHealth[];
}

/** For entry points without data sources (CLI) and tests: nothing to check. */
export const noSourceCheck: SourceGate = {
  check: () => Promise.resolve(),
  health: () => [],
};
