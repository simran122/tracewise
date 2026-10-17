import type { EnvironmentKind } from "../../shared/constants.js";
import { ValidationError } from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Clock } from "../core/system.js";
import {
  type RunEvent,
  RunStatusChanged,
  SandboxChoiceRequested,
  type SandboxChoiceChannel,
  SandboxChosen,
} from "../domain/run/run-events.js";
import type { Run } from "../domain/run/run.js";
import type { SandboxGate } from "../orchestrator/sandbox-gate.js";

interface Recommendation {
  readonly recommended: boolean;
  readonly reason: string;
}

/** One-line recommendation per environment (lookup map). The permission chain and approvals apply either way. */
const RECOMMENDATIONS: Readonly<Record<EnvironmentKind, Recommendation>> = {
  local: {
    recommended: false,
    reason: "Your own repos on this Mac: approvals already guard every action outside the read-only list.",
  },
  dev: {
    recommended: true,
    reason: "A shared dev server: the sandbox adds OS-level isolation on top of approvals.",
  },
  staging: {
    recommended: true,
    reason: "Commands may reach shared services: the sandbox adds OS-level isolation on top of approvals.",
  },
  production: {
    recommended: true,
    reason: "Production is read-only; the sandbox adds a second wall around every command.",
  },
};

export interface SandboxHistory {
  /** Your answer on the most recent other run of this project, if any. */
  lastSandboxChoice(projectId: string, excludeRunId: string): boolean | null;
}

interface Waiting {
  readonly run: Run;
  readonly resolve: () => void;
}

const RUN_SOURCE = { phase: "run" } as const;

/** Holds runs at "Run with Claude Code's sandbox?" until you answer in the chat (or Slack, later). */
export class SandboxChoiceBroker implements SandboxGate {
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly history: SandboxHistory,
    private readonly fallback: () => boolean,
    private readonly events: EventPublisher<RunEvent>,
    private readonly clock: Clock,
  ) {}

  async ask(run: Run, signal: AbortSignal): Promise<void> {
    if (!run.request.askSandbox) return;
    const { recommended, reason } = RECOMMENDATIONS[run.request.environment];
    const preselected = this.history.lastSandboxChoice(run.request.project.id, run.id) ?? this.fallback();
    run.requestSandboxChoice();
    this.events.publish(new RunStatusChanged(run.id, this.clock.now(), RUN_SOURCE, run.status));
    this.events.publish(
      new SandboxChoiceRequested(run.id, this.clock.now(), RUN_SOURCE, preselected, recommended, reason),
    );
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        this.waiting.delete(run.id);
        reject(signal.reason instanceof Error ? signal.reason : new Error("Run stopped"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.set(run.id, {
        run,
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

  choose(runId: string, enabled: boolean, via: SandboxChoiceChannel): void {
    const entry = this.waiting.get(runId);
    if (!entry) throw new ValidationError(`Run ${runId} isn't waiting for a sandbox choice`);
    entry.run.chooseSandbox(enabled);
    this.waiting.delete(runId);
    this.events.publish(new SandboxChosen(runId, this.clock.now(), RUN_SOURCE, enabled, via));
    entry.resolve();
  }
}
