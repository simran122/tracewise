import type { ApprovalDto } from "../../shared/schemas/api.js";
import {
  type RcaReport,
  type RcaRevision,
  rcaReportSchema,
  rcaHeadline,
  rcaRevisionInputSchema,
} from "../../shared/schemas/rca.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { EventPublisher } from "../core/event-bus.js";
import type { Clock, IdGenerator } from "../core/system.js";
import {
  Approval,
  type ApprovalSnapshot,
  type DecisionChannel,
  snapshotFromDto,
} from "../domain/approval/approval.js";
import { ApprovalRequested, ApprovalResolved, RcaReady, type RunEvent } from "../domain/run/run-events.js";
import type { ApprovalDecider } from "../permissions/approval-broker.js";
import type { ApprovalListFilter } from "../persistence/stores.js";

/** The bridge tool the Lead proposes a revision with (what the approval names). */
export const RCA_REVISION_TOOL_NAME = "rca_propose_revision";

const RUN_SOURCE = { phase: "run" } as const;
const REPLACED = "Replaced by a newer proposal.";
const REASON = "Update the RCA with these corrections?";

/** Where the stored RCAs and their runs are. */
export interface RevisionRuns {
  rca(runId: string): RcaReport | null;
  repoIds(runId: string): readonly string[] | null;
  replaceRca(runId: string, rca: RcaReport): boolean;
  /** Why the RCA can't be replaced right now (a fix or the run is still working), or null. */
  busy(runId: string): string | null;
}

export interface RevisionApprovals {
  save(approval: ApprovalSnapshot): void;
  get(id: string): ApprovalDto | null;
  list(filter: ApprovalListFilter): ApprovalDto[];
}

/**
 * The Lead's corrections to a finished RCA from chat (PLAN §8a-bis, run 97dbc07c): a proposal waits in the chat as
 * "Update the RCA with these corrections?" — like a Jira draft it never pauses the run, never times out and is never
 * approved automatically. Approving it replaces the stored RCA (no versions are kept), refreshes the fix memory
 * through `RcaReady`, and Fix it and Draft to Jira read the new one. A newer proposal replaces a pending older one.
 */
export class RcaRevisions implements ApprovalDecider {
  constructor(
    private readonly runs: RevisionRuns,
    private readonly approvals: RevisionApprovals,
    private readonly events: EventPublisher<RunEvent>,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  propose(runId: string, revision: RcaRevision): ApprovalSnapshot {
    const current = this.runs.rca(runId);
    if (!current)
      throw new ValidationError("There's no RCA yet: what you concluded goes into it when it's written.");
    const repos = this.runs.repoIds(runId) ?? [];
    const unknown = revision.rca.fix.changes.filter((change) => !repos.includes(change.repoId));
    if (unknown.length > 0)
      throw new ValidationError(
        `rca.fix.changes: unknown repoId ${unknown.map((c) => `"${c.repoId}"`).join(", ")}; use one of: ${repos.join(", ")}`,
      );
    for (const older of this.approvals.list({ runId, status: "pending", kinds: ["rcaRevision"] }))
      this.settle(older, "expired", "system", REPLACED);

    const revised: RcaReport = rcaReportSchema.parse({ ...revision.rca, related: current.related });
    const approval = new Approval(
      this.ids.next(),
      runId,
      "rcaRevision",
      RUN_SOURCE,
      RCA_REVISION_TOOL_NAME,
      { whatChanged: revision.whatChanged, before: rcaHeadline(current), revised },
      REASON,
      this.clock.now(),
    );
    const snapshot = approval.snapshot();
    this.approvals.save(snapshot);
    this.events.publish(
      new ApprovalRequested(
        runId,
        this.clock.now(),
        RUN_SOURCE,
        snapshot.id,
        snapshot.toolName,
        snapshot.input,
        snapshot.reason,
        null,
        "rcaRevision",
      ),
    );
    return snapshot;
  }

  /** Deny keeps the stored RCA; Approve replaces it (the facade sends it through the audited `RcaReviseCommand`). */
  decide(approvalId: string, approve: boolean, via: DecisionChannel, note: string | null): ApprovalSnapshot {
    return approve ? this.apply(approvalId, via) : this.settle(this.pending(approvalId), "denied", via, note);
  }

  /** Your Approve: the revised RCA replaces the stored one. Refused while the run (e.g. a fix) is still working. */
  apply(approvalId: string, via: DecisionChannel): ApprovalSnapshot {
    if (via === "auto") throw new ValidationError("An RCA revision is never approved automatically.");
    const stored = this.pending(approvalId);
    const busy = this.runs.busy(stored.runId);
    if (busy) throw new ValidationError(busy);
    const input = rcaRevisionInputSchema.parse(stored.input);
    const now = this.clock.now();
    const revised: RcaReport = {
      ...input.revised,
      revisedFromChat: { at: now.toISOString(), whatChanged: input.whatChanged },
    };
    if (!this.runs.replaceRca(stored.runId, revised))
      throw new NotFoundError(`Run ${stored.runId} has no RCA to replace`);
    const snapshot = this.settle(stored, "approved", via, null);
    this.events.publish(new RcaReady(stored.runId, now, RUN_SOURCE, revised));
    return snapshot;
  }

  private pending(approvalId: string): ApprovalDto {
    const stored = this.approvals.get(approvalId);
    if (stored?.kind !== "rcaRevision") throw new NotFoundError(`No RCA revision ${approvalId}`);
    if (stored.status !== "pending")
      throw new ValidationError(`This RCA revision was already ${stored.status}.`);
    return stored;
  }

  private settle(
    stored: ApprovalDto,
    outcome: "approved" | "denied" | "expired",
    via: DecisionChannel,
    note: string | null,
  ): ApprovalSnapshot {
    const approval = Approval.restore(snapshotFromDto(stored));
    approval.decide(outcome, via, note, this.clock.now());
    const snapshot = approval.snapshot();
    this.approvals.save(snapshot);
    this.events.publish(
      new ApprovalResolved(stored.runId, this.clock.now(), RUN_SOURCE, stored.id, outcome, note, via),
    );
    return snapshot;
  }
}
