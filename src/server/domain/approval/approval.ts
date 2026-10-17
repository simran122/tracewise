import type { DECISION_CHANNELS } from "../../../shared/schemas/events.js";
import { IllegalStateTransitionError } from "../../core/errors.js";
import type { ApprovalOutcome, EventSource } from "../run/run-events.js";

export type ApprovalKind = "tool" | "jiraComment" | "jiraTransition";
export type ApprovalStatus = "pending" | ApprovalOutcome;
/** "auto": approved without asking because the run is in Auto mode. */
export type DecisionChannel = (typeof DECISION_CHANNELS)[number];

export interface ApprovalSnapshot {
  readonly id: string;
  readonly runId: string;
  readonly kind: ApprovalKind;
  readonly source: EventSource;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reason: string;
  readonly status: ApprovalStatus;
  readonly decidedVia: DecisionChannel | null;
  readonly note: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

/** A request for the user's decision. Decided exactly once. */
export class Approval {
  private statusValue: ApprovalStatus = "pending";
  private decidedViaValue: DecisionChannel | null = null;
  private noteValue: string | null = null;
  private decidedAtValue: Date | null = null;

  constructor(
    readonly id: string,
    readonly runId: string,
    readonly kind: ApprovalKind,
    readonly source: EventSource,
    readonly toolName: string,
    readonly input: Readonly<Record<string, unknown>>,
    readonly reason: string,
    readonly createdAt: Date,
  ) {}

  get status(): ApprovalStatus {
    return this.statusValue;
  }

  get isPending(): boolean {
    return this.statusValue === "pending";
  }

  decide(outcome: ApprovalOutcome, via: DecisionChannel, note: string | null, at: Date): void {
    if (!this.isPending)
      throw new IllegalStateTransitionError(this.statusValue, `mark the approval ${outcome}`);
    this.statusValue = outcome;
    this.decidedViaValue = via;
    this.noteValue = note;
    this.decidedAtValue = at;
  }

  snapshot(): ApprovalSnapshot {
    return {
      id: this.id,
      runId: this.runId,
      kind: this.kind,
      source: this.source,
      toolName: this.toolName,
      input: this.input,
      reason: this.reason,
      status: this.statusValue,
      decidedVia: this.decidedViaValue,
      note: this.noteValue,
      createdAt: this.createdAt.toISOString(),
      decidedAt: this.decidedAtValue?.toISOString() ?? null,
    };
  }
}
