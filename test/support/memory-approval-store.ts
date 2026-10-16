import type { ApprovalDto } from "../../src/shared/schemas/api.js";
import type { ApprovalSnapshot } from "../../src/server/domain/approval/approval.js";
import type { ApprovalStore } from "../../src/server/permissions/approval-broker.js";

export class MemoryApprovalStore implements ApprovalStore {
  readonly saved = new Map<string, ApprovalSnapshot>();

  save(approval: ApprovalSnapshot): void {
    this.saved.set(approval.id, approval);
  }

  list(filter: { status?: ApprovalSnapshot["status"]; runId?: string }): ApprovalDto[] {
    return [...this.saved.values()]
      .filter(
        (a) =>
          (filter.status === undefined || a.status === filter.status) &&
          (filter.runId === undefined || a.runId === filter.runId),
      )
      .map((a) => ({ ...a, input: { ...a.input }, source: { ...a.source } }));
  }
}
