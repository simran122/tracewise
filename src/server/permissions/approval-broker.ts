import type { ApprovalDto } from "../../shared/schemas/api.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Clock, IdGenerator } from "../core/system.js";
import {
  Approval,
  type ApprovalKind,
  type ApprovalSnapshot,
  type DecisionChannel,
} from "../domain/approval/approval.js";
import {
  ApprovalRequested,
  ApprovalResolved,
  type ApprovalOutcome,
  type EventSource,
  type RunEvent,
} from "../domain/run/run-events.js";

export interface ApprovalStore {
  save(approval: ApprovalSnapshot): void;
  list(filter: { status?: ApprovalSnapshot["status"]; runId?: string }): ApprovalDto[];
}

/** Records your decision on one approval. */
export interface ApprovalDecider {
  decide(approvalId: string, approve: boolean, via: DecisionChannel, note: string | null): ApprovalSnapshot;
}

/**
 * Decisions go to whoever holds that kind of approval: tool calls wait in the broker, Jira drafts in the store
 * (PLAN §9.3). One endpoint and one command for both.
 */
export class ApprovalDecisions implements ApprovalDecider {
  constructor(
    private readonly lookup: { get(id: string): Pick<ApprovalDto, "kind"> | null },
    private readonly deciders: Readonly<Record<ApprovalKind, ApprovalDecider>>,
  ) {}

  decide(approvalId: string, approve: boolean, via: DecisionChannel, note: string | null): ApprovalSnapshot {
    const known = this.lookup.get(approvalId);
    if (!known) throw new NotFoundError(`No approval ${approvalId}`);
    return this.deciders[known.kind].decide(approvalId, approve, via, note);
  }
}

export interface ApprovalRequestInput {
  readonly runId: string;
  readonly kind: ApprovalKind;
  readonly source: EventSource;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reason: string;
  /** The tool call this approval is for, when the CLI gave one: the chat shows them together. */
  readonly toolUseId: string | null;
}

export interface Resolution {
  readonly approvalId: string;
  readonly outcome: ApprovalOutcome;
  readonly note: string | null;
  readonly via: DecisionChannel;
}

interface Pending {
  readonly approval: Approval;
  readonly resolve: (resolution: Resolution) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Holds approvals until the user decides (dashboard or Slack; first decision wins).
 * Unanswered approvals expire after `timeoutMs`; stopping a run expires all of its pending approvals.
 */
export class ApprovalBroker implements ApprovalDecider {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly store: ApprovalStore,
    private readonly events: EventPublisher<RunEvent>,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly timeoutMs: number,
  ) {}

  request(input: ApprovalRequestInput): Promise<Resolution> {
    const approval = this.create(input);
    return new Promise<Resolution>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(approval.id, "expired", "timeout", "No decision before the approval timed out.");
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(approval.id, { approval, resolve, timer });
      this.publishRequested(approval, input);
    });
  }

  /**
   * Auto mode: the approval is created and approved at once, so it still shows in the run and the Approvals page
   * (decided via "auto"). It is never pending, so the run doesn't pause for it.
   */
  approveAutomatically(input: ApprovalRequestInput): Resolution {
    // Jira writes are never approved automatically, in any mode (PLAN §9.3, §9.6).
    if (input.kind !== "tool") throw new ValidationError("Only tool calls can be approved automatically.");
    const approval = this.create(input);
    const note = "Approved automatically (Auto mode).";
    this.publishRequested(approval, input);
    approval.decide("approved", "auto", note, this.clock.now());
    this.store.save(approval.snapshot());
    this.events.publish(
      new ApprovalResolved(
        input.runId,
        this.clock.now(),
        input.source,
        approval.id,
        "approved",
        note,
        "auto",
      ),
    );
    return { approvalId: approval.id, outcome: "approved", note, via: "auto" };
  }

  decide(approvalId: string, approve: boolean, via: DecisionChannel, note: string | null): ApprovalSnapshot {
    if (!this.pending.has(approvalId)) {
      const known = this.store.list({}).find((approval) => approval.id === approvalId);
      if (!known) throw new NotFoundError(`No approval ${approvalId}`);
      throw new ValidationError(`Approval ${approvalId} was already ${known.status}`);
    }
    return this.settle(approvalId, approve ? "approved" : "denied", via, note);
  }

  expireRun(runId: string, reason: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.approval.runId === runId) this.settle(id, "expired", "system", reason);
    }
  }

  pendingCount(runId: string): number {
    return [...this.pending.values()].filter((entry) => entry.approval.runId === runId).length;
  }

  private create(input: ApprovalRequestInput): Approval {
    const approval = new Approval(
      this.ids.next(),
      input.runId,
      input.kind,
      input.source,
      input.toolName,
      input.input,
      input.reason,
      this.clock.now(),
    );
    this.store.save(approval.snapshot());
    return approval;
  }

  private publishRequested(approval: Approval, input: ApprovalRequestInput): void {
    this.events.publish(
      new ApprovalRequested(
        input.runId,
        this.clock.now(),
        input.source,
        approval.id,
        input.toolName,
        input.input,
        input.reason,
        input.toolUseId,
        input.kind,
      ),
    );
  }

  private settle(
    approvalId: string,
    outcome: ApprovalOutcome,
    via: DecisionChannel,
    note: string | null,
  ): ApprovalSnapshot {
    const entry = this.pending.get(approvalId);
    if (!entry) throw new NotFoundError(`No pending approval ${approvalId}`);
    this.pending.delete(approvalId);
    clearTimeout(entry.timer);
    entry.approval.decide(outcome, via, note, this.clock.now());
    const snapshot = entry.approval.snapshot();
    this.store.save(snapshot);
    this.events.publish(
      new ApprovalResolved(
        entry.approval.runId,
        this.clock.now(),
        entry.approval.source,
        approvalId,
        outcome,
        note,
        via,
      ),
    );
    entry.resolve({ approvalId, outcome, note, via });
    return snapshot;
  }
}
