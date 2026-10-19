import { z } from "zod";
import { approvalDtoSchema } from "../../shared/schemas/api.js";
import {
  JIRA_ACTION_STATES,
  JIRA_DRAFT_PURPOSES,
  type JiraActionKind,
  type JiraActionState,
  type JiraDraftPurpose,
} from "../../shared/schemas/jira-actions.js";
import type { Clock } from "../core/system.js";
import type { ApprovalSnapshot } from "../domain/approval/approval.js";
import type { JiraActionRecords, JiraActionRow, NewJiraAction } from "../jira-actions/jira-drafts.js";
import type { Database } from "./database.js";
import type { SqliteApprovalStore } from "./stores.js";

const snapshotRow = z.object({
  snapshot_json: z.string().transform((text): ApprovalSnapshot => {
    const dto = approvalDtoSchema.parse(JSON.parse(text));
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
  }),
});

const actionRow = z.object({
  approval_id: z.string(),
  run_id: z.string(),
  purpose: z.enum(JIRA_DRAFT_PURPOSES),
  issue_key: z.string(),
  payload_hash: z.string(),
  state: z.enum(JIRA_ACTION_STATES),
  attempts: z.number(),
  detail: z.string().nullable(),
  sent_at: z.string().nullable(),
});

const toAction = (row: z.infer<typeof actionRow>): JiraActionRow => ({
  approvalId: row.approval_id,
  runId: row.run_id,
  purpose: row.purpose,
  issueKey: row.issue_key,
  payloadHash: row.payload_hash,
  state: row.state,
  attempts: row.attempts,
  detail: row.detail,
  sentAt: row.sent_at,
});

/** Jira drafts' approvals plus their `jira_actions` rows (migration 23). */
export class SqliteJiraActionStore implements JiraActionRecords {
  constructor(
    private readonly db: Database,
    private readonly approvals: SqliteApprovalStore,
    private readonly clock: Clock,
  ) {}

  createDraft(approval: ApprovalSnapshot, action: NewJiraAction): void {
    this.db.transaction(() => {
      this.approvals.save(approval);
      this.db.run(
        `INSERT INTO jira_actions (approval_id, run_id, purpose, issue_key, payload_hash, state, updated_at)
         VALUES (:id, :run, :purpose, :issue, :hash, 'drafted', :at)`,
        {
          id: approval.id,
          run: approval.runId,
          purpose: action.purpose,
          issue: action.issueKey,
          hash: action.payloadHash,
          at: this.clock.now().toISOString(),
        },
      );
    });
  }

  hasPurpose(runId: string, purpose: JiraDraftPurpose): boolean {
    return (
      this.db.get(
        "SELECT approval_id FROM jira_actions WHERE run_id = :run AND purpose = :purpose LIMIT 1",
        z.object({ approval_id: z.string() }),
        { run: runId, purpose },
      ) !== null
    );
  }

  pendingDrafts(runId: string, kind: JiraActionKind, issueKey: string): ApprovalSnapshot[] {
    return this.db
      .all(
        `SELECT a.snapshot_json FROM approvals a JOIN jira_actions j ON j.approval_id = a.id
         WHERE a.run_id = :run AND a.kind = :kind AND a.status = 'pending' AND j.issue_key = :issue`,
        snapshotRow,
        { run: runId, kind, issue: issueKey },
      )
      .map((row) => row.snapshot_json);
  }

  approval(approvalId: string): ApprovalSnapshot | null {
    return (
      this.db.get("SELECT snapshot_json FROM approvals WHERE id = :id", snapshotRow, { id: approvalId })
        ?.snapshot_json ?? null
    );
  }

  saveApproval(approval: ApprovalSnapshot): void {
    this.approvals.save(approval);
  }

  action(approvalId: string): JiraActionRow | null {
    const row = this.db.get("SELECT * FROM jira_actions WHERE approval_id = :id", actionRow, {
      id: approvalId,
    });
    return row ? toAction(row) : null;
  }

  claim(approvalId: string, from: JiraActionState): boolean {
    return (
      this.db.run(
        `UPDATE jira_actions SET state = 'sending', attempts = attempts + 1, detail = NULL, updated_at = :at
         WHERE approval_id = :id AND state = :from`,
        { id: approvalId, from, at: this.clock.now().toISOString() },
      ) === 1
    );
  }

  finish(approvalId: string, state: "sent" | "failed", detail: string | null): void {
    const at = this.clock.now().toISOString();
    this.db.run(
      `UPDATE jira_actions SET state = :state, detail = :detail, updated_at = :at,
         sent_at = CASE WHEN :state = 'sent' THEN :at ELSE sent_at END
       WHERE approval_id = :id AND state = 'sending'`,
      { id: approvalId, state, detail, at },
    );
  }

  failInterrupted(detail: string): number {
    return this.db.run(
      "UPDATE jira_actions SET state = 'failed', detail = :detail, updated_at = :at WHERE state = 'sending'",
      { detail, at: this.clock.now().toISOString() },
    );
  }
}
