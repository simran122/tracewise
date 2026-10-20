import type { StopHow } from "../../shared/schemas/lead.js";
import type { SessionLimits } from "../core/config.js";
import { AgentStoppedError } from "../core/errors.js";

/** One agent's lane of a run: its own stop signal next to the run's. */
export interface LaneSignals {
  /** A fresh signal for the lane's next session: aborted when the run stops or when you stop this agent. */
  signal(runId: string, repoId: string, run: AbortSignal): AbortSignal;
  /** The lane's session ended: nothing left to stop. */
  release(runId: string, repoId: string): void;
}

/** Lane signals that are only the run's (the CLI: nobody stops one agent). */
export const NO_LANES: LaneSignals = { signal: (_runId, _repoId, run) => run, release: () => undefined };

/** "Report now": only the structured result (its StructuredOutput call), within 2 minutes. */
export const AGENT_WRAP_UP_LIMITS: SessionLimits = { maxToolCalls: 1, timeoutMs: 2 * 60_000 };

const key = (runId: string, repoId: string): string => `${runId}|${repoId}`;

/**
 * Per-lane stop controls (PLAN §8a-bis): an AbortController per run|repo, combined with the run's own signal with
 * `AbortSignal.any`, so stopping one agent leaves the run and its other agents running.
 */
export class LaneControls implements LaneSignals {
  private readonly lanes = new Map<string, AbortController>();

  signal(runId: string, repoId: string, run: AbortSignal): AbortSignal {
    const controller = new AbortController();
    this.lanes.set(key(runId, repoId), controller);
    return AbortSignal.any([run, controller.signal]);
  }

  release(runId: string, repoId: string): void {
    this.lanes.delete(key(runId, repoId));
  }

  /** Stops the lane's current session. False when it has none running (nothing to stop). */
  stop(runId: string, repoId: string, how: StopHow): boolean {
    const controller = this.lanes.get(key(runId, repoId));
    if (!controller || controller.signal.aborted) return false;
    controller.abort(new AgentStoppedError(how));
    return true;
  }

  isRunning(runId: string, repoId: string): boolean {
    const controller = this.lanes.get(key(runId, repoId));
    return controller !== undefined && !controller.signal.aborted;
  }

  forgetRun(runId: string): void {
    for (const lane of this.lanes.keys()) if (lane.startsWith(`${runId}|`)) this.lanes.delete(lane);
  }
}

/** Reads `aborted` through a call, so TypeScript doesn't keep a narrowing across awaits. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted;

/** How the lane was stopped, when it was (not the run). */
const stopOf = (signal: AbortSignal): StopHow | null =>
  signal.reason instanceof AgentStoppedError ? signal.reason.how : null;

export interface LaneWork<T> {
  /** The lane's session. */
  readonly run: (signal: AbortSignal) => Promise<T>;
  /** "Report now": resumes the stopped session for its result; null when there's no session to resume. */
  readonly wrapUp: () => ((signal: AbortSignal) => Promise<T>) | null;
}

/**
 * Runs one agent's session in its lane. Stopped with `wrapUp`, the session is resumed once to report what it found;
 * if that fails too (or there's nothing to resume), or it was stopped with `stop`, it throws `AgentStoppedError("stop")`.
 * A stopped run throws as before.
 */
export const runInLane = async <T>(
  lanes: LaneSignals,
  runId: string,
  repoId: string,
  run: AbortSignal,
  work: LaneWork<T>,
): Promise<T> => {
  const lane = lanes.signal(runId, repoId, run);
  try {
    return await work.run(lane);
  } catch (error: unknown) {
    const how = stopOf(lane);
    if (how === null || run.aborted) throw error;
    const wrapUp = how === "wrapUp" ? work.wrapUp() : null;
    if (!wrapUp) throw new AgentStoppedError("stop");
    const wrapLane = lanes.signal(runId, repoId, run);
    try {
      return await wrapUp(wrapLane);
    } catch (wrapError: unknown) {
      if (isAborted(run)) throw wrapError;
      throw new AgentStoppedError("stop");
    }
  } finally {
    lanes.release(runId, repoId);
  }
};

/** The Lead's notes a lane hasn't read yet (its inbox): a wrap-up gets them with "report now". */
export interface UnreadLeadNotes {
  take(runId: string, repoId: string): string[];
}

/** No inbox (the CLI). */
export const NO_NOTES: UnreadLeadNotes = { take: () => [] };
