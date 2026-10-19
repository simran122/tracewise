import { createHash } from "node:crypto";
import {
  JIRA_PAYLOAD_SCHEMAS,
  type JiraActionKind,
  type JiraActionState,
  type JiraCommentPayload,
  type JiraDraftPurpose,
  type JiraTransitionPayload,
  isJiraActionKind,
} from "../../shared/schemas/jira-actions.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Clock, IdGenerator } from "../core/system.js";
import { Approval, type ApprovalSnapshot, type DecisionChannel } from "../domain/approval/approval.js";
import { ApprovalRequested, ApprovalResolved, type RunEvent } from "../domain/run/run-events.js";
import { JIRA_WRITE_TOOL } from "../integrations/jira-writer.js";
import type { ApprovalDecider } from "../permissions/approval-broker.js";

/** One Jira draft's write, as stored next to its approval. */
export interface JiraActionRow {
  readonly approvalId: string;
  readonly runId: string;
  readonly purpose: JiraDraftPurpose;
  readonly issueKey: string;
  /** SHA-256 of the payload you saw and approved; a different payload at send time is refused. */
  readonly payloadHash: string;
  readonly state: JiraActionState;
  readonly attempts: number;
  readonly detail: string | null;
  readonly sentAt: string | null;
}

export interface NewJiraAction {
  readonly purpose: JiraDraftPurpose;
  readonly issueKey: string;
  readonly payloadHash: string;
}

export interface JiraActionRecords {
  /** The draft's approval and its action row, saved together. */
  createDraft(approval: ApprovalSnapshot, action: NewJiraAction): void;
  hasPurpose(runId: string, purpose: JiraDraftPurpose): boolean;
  pendingDrafts(runId: string, kind: JiraActionKind, issueKey: string): ApprovalSnapshot[];
  approval(approvalId: string): ApprovalSnapshot | null;
  saveApproval(approval: ApprovalSnapshot): void;
  action(approvalId: string): JiraActionRow | null;
  /** Moves the action from `from` to `sending` (and counts the attempt); false when it wasn't in `from`. */
  claim(approvalId: string, from: JiraActionState): boolean;
  finish(approvalId: string, state: "sent" | "failed", detail: string | null): void;
  /** After a restart: a write cut off mid-flight is failed, never re-sent by itself. */
  failInterrupted(detail: string): number;
}

/** The payload exactly as drafted, keyed by kind. */
export type JiraDraftPayload =
  | { readonly kind: "jiraComment"; readonly payload: JiraCommentPayload }
  | { readonly kind: "jiraTransition"; readonly payload: JiraTransitionPayload };

export interface JiraDraftInput {
  readonly runId: string;
  readonly purpose: JiraDraftPurpose;
  readonly draft: JiraDraftPayload;
  /** One line for the approval, e.g. "Move ABC-1 to In Review: the run succeeded." */
  readonly reason: string;
}

/** Stable across key order: the hash is of what's sent, not how an object happened to be built. */
export const hashJiraPayload = (payload: Readonly<Record<string, unknown>>): string =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))))
    .digest("hex");

const RUN_SOURCE = { phase: "run" } as const;
const REPLACED = "Replaced by a newer draft.";

/**
 * Jira drafts (PLAN §9.3): approvals that wait for your click, kept in the store rather than the broker — nothing
 * waits on them, so they never pause a run, never time out, and survive restarts. A newer draft of the same kind for
 * the same run and ticket replaces a pending older one. There is no way to approve one automatically.
 */
export class JiraDrafts implements ApprovalDecider {
  constructor(
    private readonly records: JiraActionRecords,
    private readonly events: EventPublisher<RunEvent>,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  draft(input: JiraDraftInput): ApprovalSnapshot {
    const { kind } = input.draft;
    const payload = JIRA_PAYLOAD_SCHEMAS[kind].parse(input.draft.payload);
    for (const older of this.records.pendingDrafts(input.runId, kind, payload.issueKey)) {
      this.settle(older, "expired", "system", REPLACED);
    }
    const approval = new Approval(
      this.ids.next(),
      input.runId,
      kind,
      RUN_SOURCE,
      JIRA_WRITE_TOOL[kind],
      { ...payload },
      input.reason,
      this.clock.now(),
    );
    const snapshot = approval.snapshot();
    this.records.createDraft(snapshot, {
      purpose: input.purpose,
      issueKey: payload.issueKey,
      payloadHash: hashJiraPayload(snapshot.input),
    });
    this.events.publish(
      new ApprovalRequested(
        input.runId,
        this.clock.now(),
        RUN_SOURCE,
        snapshot.id,
        snapshot.toolName,
        snapshot.input,
        snapshot.reason,
        null,
        kind,
      ),
    );
    return snapshot;
  }

  hasDrafted(runId: string, purpose: JiraDraftPurpose): boolean {
    return this.records.hasPurpose(runId, purpose);
  }

  /** Your Approve / Deny on a Jira draft. Approving records the decision only; the executor sends it. */
  decide(approvalId: string, approve: boolean, via: DecisionChannel, note: string | null): ApprovalSnapshot {
    if (via === "auto") throw new ValidationError("A Jira draft is never approved automatically.");
    const stored = this.records.approval(approvalId);
    if (!stored || !isJiraActionKind(stored.kind)) throw new NotFoundError(`No Jira draft ${approvalId}`);
    if (stored.status !== "pending")
      throw new ValidationError(`This Jira draft was already ${stored.status}.`);
    return this.settle(stored, approve ? "approved" : "denied", via, note);
  }

  private settle(
    stored: ApprovalSnapshot,
    outcome: "approved" | "denied" | "expired",
    via: DecisionChannel,
    note: string | null,
  ): ApprovalSnapshot {
    const approval = Approval.restore(stored);
    approval.decide(outcome, via, note, this.clock.now());
    const snapshot = approval.snapshot();
    this.records.saveApproval(snapshot);
    this.events.publish(
      new ApprovalResolved(
        snapshot.runId,
        this.clock.now(),
        snapshot.source,
        snapshot.id,
        outcome,
        note,
        via,
      ),
    );
    return snapshot;
  }
}
