import type { ApprovalDto } from "../../../shared/schemas/api.js";
import type { APPROVAL_KINDS, DECISION_CHANNELS } from "../../../shared/schemas/events.js";
import { IllegalStateTransitionError } from "../../core/errors.js";
import type { ApprovalOutcome, EventSource } from "../run/run-events.js";

export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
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

/** A stored approval's wire shape back as a snapshot (without the Jira send state the store joins in). */
export const snapshotFromDto = (dto: ApprovalDto): ApprovalSnapshot => {
  const { repoId } = dto.source;
  return {
    id: dto.id,
    runId: dto.runId,
    kind: dto.kind,
    source: repoId === undefined ? { phase: dto.source.phase } : { phase: dto.source.phase, repoId },
    toolName: dto.toolName,
    input: dto.input,
    reason: dto.reason,
    status: dto.status,
    decidedVia: dto.decidedVia,
    note: dto.note,
    createdAt: dto.createdAt,
    decidedAt: dto.decidedAt,
  };
};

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

  /** A stored approval, back as a domain object (Jira drafts are decided from the store, PLAN §9.3). */
  static restore(snapshot: ApprovalSnapshot): Approval {
    const approval = new Approval(
      snapshot.id,
      snapshot.runId,
      snapshot.kind,
      snapshot.source,
      snapshot.toolName,
      snapshot.input,
      snapshot.reason,
      new Date(snapshot.createdAt),
    );
    approval.statusValue = snapshot.status;
    approval.decidedViaValue = snapshot.decidedVia;
    approval.noteValue = snapshot.note;
    approval.decidedAtValue = snapshot.decidedAt === null ? null : new Date(snapshot.decidedAt);
    return approval;
  }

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
