import { z } from "zod";
import {
  EFFORT_LEVELS,
  ENVIRONMENT_KINDS,
  RUN_MODES,
  SPECIALIST_NAMES,
  TRIGGER_KINDS,
} from "../../shared/constants.js";
import type { ApprovalDto, HealthNotice, RunDetail, RunSummary } from "../../shared/schemas/api.js";
import { HEALTH_NOTICE_KINDS, approvalDtoSchema } from "../../shared/schemas/api.js";
import { runEventDtoSchema, runStatusSchema, type StoredRunEvent } from "../../shared/schemas/events.js";
import { type ProjectDto, projectSchema } from "../../shared/schemas/project.js";
import {
  type RcaReport,
  rcaReportSchema,
  repoFindingsSchema,
  triagePlanSchema,
} from "../../shared/schemas/rca.js";
import { repoFixSchema } from "../../shared/schemas/fix.js";
import { JIRA_ACTION_STATES } from "../../shared/schemas/jira-actions.js";
import { runBriefSchema } from "../../shared/schemas/brief.js";
import type { Clock } from "../core/system.js";
import type { ApprovalSnapshot } from "../domain/approval/approval.js";
import { Project } from "../domain/project/project.js";
import type { RunEvent } from "../domain/run/run-events.js";
import { Run } from "../domain/run/run.js";
import { RepoInvestigation } from "../domain/run/repo-investigation.js";
import { RunRequestBuilder, type TriggerKind } from "../domain/run/run-request.js";
import type { RunListQuery } from "../../shared/schemas/api.js";
import { type AppSettings, appSettingsSchema } from "../../shared/schemas/settings.js";
import type { ApprovalStore } from "../permissions/approval-broker.js";
import { TimelineDtoVisitor } from "../reporting/timeline-dto-visitor.js";
import type { Database } from "./database.js";

/** JSON column → validated value. */
const json = <TSchema extends z.ZodType>(schema: TSchema) =>
  z.string().transform((text, ctx): z.infer<TSchema> => {
    const parsed = schema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      ctx.addIssue({ code: "custom", message: parsed.error.message });
      return z.NEVER;
    }
    return parsed.data;
  });
const nullableJson = <TSchema extends z.ZodType>(schema: TSchema) => json(schema).nullable();

// ---------------------------------------------------------------- projects

const projectRow = z.object({ definition_json: json(projectSchema) });

export class ProjectStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  save(project: ProjectDto): void {
    this.db.run(
      `INSERT INTO projects (id, name, definition_json, updated_at) VALUES (:id, :name, :definition, :at)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, definition_json = excluded.definition_json, updated_at = excluded.updated_at`,
      {
        id: project.id,
        name: project.name,
        definition: JSON.stringify(project),
        at: this.clock.now().toISOString(),
      },
    );
  }

  list(): ProjectDto[] {
    return this.db
      .all("SELECT definition_json FROM projects ORDER BY name", projectRow)
      .map((row) => row.definition_json);
  }

  get(id: string): Project | null {
    const row = this.db.get("SELECT definition_json FROM projects WHERE id = :id", projectRow, { id });
    return row ? new Project(row.definition_json) : null;
  }

  /** Removes the project row. Its runs, data sources, credentials and KMS state are cleaned up by ProjectRemover. */
  delete(id: string): void {
    this.db.run("DELETE FROM projects WHERE id = :id", { id });
  }
}

// ---------------------------------------------------------------- runs

const runRow = z.object({
  id: z.string(),
  project_id: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  mode: z.enum(RUN_MODES),
  model: z.string(),
  effort: z.enum(EFFORT_LEVELS).nullable(),
  sandbox: z.number().transform((value) => value === 1),
  trigger_kind: z.enum(TRIGGER_KINDS),
  trigger_ref: z.string().nullable(),
  triage_session_id: z.string().nullable(),
  chat_session_id: z.string().nullable(),
  problem: z.string(),
  status: runStatusSchema,
  triage_json: nullableJson(triagePlanSchema),
  rca_json: nullableJson(rcaReportSchema),
  brief_json: nullableJson(runBriefSchema),
  failure: z.string().nullable(),
  title: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const investigationRow = z.object({
  repo_id: z.string(),
  cwd: z.string(),
  specialist: z.enum(SPECIALIST_NAMES),
  focus: z.string(),
  session_id: z.string().nullable(),
  status: z.enum(["pending", "running", "completed", "failed"]),
  findings_json: nullableJson(repoFindingsSchema),
  failure: z.string().nullable(),
  fix_json: nullableJson(repoFixSchema),
});

type RunRow = z.infer<typeof runRow>;

const toSummary = (row: RunRow): RunSummary => ({
  id: row.id,
  projectId: row.project_id,
  environment: row.environment,
  mode: row.mode,
  model: row.model,
  effort: row.effort,
  problem: row.problem,
  status: row.status,
  trigger: row.trigger_kind,
  title: row.rca_json?.title ?? row.title,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** Persists run snapshots. Written whenever the run's status changes. */
export class RunStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** Claude's short title for a run (P4d); kept apart from `save` so a snapshot never overwrites it. */
  setTitle(runId: string, title: string): void {
    this.db.run("UPDATE runs SET title = :title WHERE id = :id", { id: runId, title });
  }

  /** Records the run's chat session only: a chat answer must not write back a run read before it (maybe stale). */
  saveChatSession(runId: string, sessionId: string): void {
    this.db.run("UPDATE runs SET chat_session_id = :session WHERE id = :id", {
      id: runId,
      session: sessionId,
    });
  }

  /** Your approved RCA revision replaces the stored RCA (no versions are kept). False when the run has no RCA. */
  replaceRca(runId: string, rca: RcaReport): boolean {
    return (
      this.db.run(
        "UPDATE runs SET rca_json = :rca, updated_at = :now WHERE id = :id AND rca_json IS NOT NULL",
        {
          id: runId,
          rca: JSON.stringify(rca),
          now: this.clock.now().toISOString(),
        },
      ) > 0
    );
  }

  save(run: Run): void {
    const { request } = run;
    const now = this.clock.now().toISOString();
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO runs (id, project_id, environment, mode, model, effort, sandbox, trigger_kind, trigger_ref, problem, status,
                           triage_session_id, chat_session_id, triage_json, rca_json, brief_json, failure, created_at, updated_at)
         VALUES (:id, :project, :env, :mode, :model, :effort, :sandbox, :triggerKind, :triggerRef, :problem, :status,
                 :triageSession, :chatSession, :triage, :rca, :brief, :failure, :created, :updated)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status, mode = excluded.mode, sandbox = excluded.sandbox, triage_session_id = excluded.triage_session_id,
           chat_session_id = excluded.chat_session_id,
           triage_json = excluded.triage_json, rca_json = excluded.rca_json, brief_json = excluded.brief_json,
           failure = excluded.failure,
           updated_at = excluded.updated_at`,
        {
          id: run.id,
          project: request.project.id,
          env: request.environment,
          mode: request.mode,
          model: request.model,
          effort: request.effort,
          sandbox: request.sandbox ? 1 : 0,
          triggerKind: request.trigger.kind,
          triggerRef: request.trigger.reference ?? null,
          problem: request.problem,
          status: run.status,
          triageSession: run.triageSessionId,
          chatSession: run.chatSessionId,
          triage: run.triagePlan ? JSON.stringify(run.triagePlan) : null,
          rca: run.rca ? JSON.stringify(run.rca) : null,
          brief: run.brief ? JSON.stringify(run.brief.toDto()) : null,
          failure: run.failure,
          created: run.createdAt.toISOString(),
          updated: now,
        },
      );
      for (const investigation of run.investigations) {
        this.db.run(
          `INSERT INTO repo_investigations (run_id, repo_id, specialist, focus, cwd, session_id, status, findings_json, failure, fix_json)
           VALUES (:run, :repo, :specialist, :focus, :cwd, :session, :status, :findings, :failure, :fix)
           ON CONFLICT (run_id, repo_id) DO UPDATE SET session_id = excluded.session_id, status = excluded.status,
             findings_json = excluded.findings_json, failure = excluded.failure, fix_json = excluded.fix_json`,
          {
            run: run.id,
            repo: investigation.repoId,
            specialist: investigation.specialist,
            focus: investigation.focus,
            cwd: investigation.cwd,
            session: investigation.sessionId,
            status: investigation.status,
            findings: investigation.findings ? JSON.stringify(investigation.findings) : null,
            failure: investigation.failure,
            fix: investigation.fix ? JSON.stringify(investigation.fix) : null,
          },
        );
      }
    });
  }

  list(filter: RunListQuery = {}): RunSummary[] {
    return this.db
      .all(
        `SELECT * FROM runs
         WHERE (:project IS NULL OR project_id = :project)
           AND (:env IS NULL OR environment = :env)
           AND (:trigger IS NULL OR trigger_kind = :trigger)
           AND (:statuses IS NULL OR status IN (SELECT value FROM json_each(:statuses)))
         ORDER BY created_at DESC LIMIT :limit`,
        runRow,
        {
          project: filter.projectId ?? null,
          env: filter.environment ?? null,
          trigger: filter.trigger ?? null,
          statuses: filter.status ? JSON.stringify(filter.status) : null,
          limit: filter.limit ?? 100,
        },
      )
      .map(toSummary);
  }

  get(id: string): RunDetail | null {
    const row = this.db.get("SELECT * FROM runs WHERE id = :id", runRow, { id });
    if (!row) return null;
    const investigations = this.db.all(
      "SELECT * FROM repo_investigations WHERE run_id = :id ORDER BY repo_id",
      investigationRow,
      { id },
    );
    return {
      ...toSummary(row),
      sandbox: row.sandbox,
      triggerReference: row.trigger_ref,
      triage: row.triage_json,
      rca: row.rca_json,
      brief: row.brief_json,
      failure: row.failure,
      investigations: investigations.map((inv) => ({
        repoId: inv.repo_id,
        specialist: inv.specialist,
        focus: inv.focus,
        status: inv.status,
        sessionId: inv.session_id,
        findings: inv.findings_json,
        failure: inv.failure,
        fix: inv.fix_json,
      })),
    };
  }

  /** Brings a finished run back as a domain object, e.g. to chat with its Lead. */
  restore(id: string, project: Project): Run | null {
    const row = this.db.get("SELECT * FROM runs WHERE id = :id", runRow, { id });
    if (!row) return null;
    const investigations = this.db
      .all("SELECT * FROM repo_investigations WHERE run_id = :id ORDER BY repo_id", investigationRow, { id })
      .map((inv) =>
        RepoInvestigation.restore({
          repoId: inv.repo_id,
          specialist: inv.specialist,
          focus: inv.focus,
          cwd: inv.cwd,
          status: inv.status,
          sessionId: inv.session_id,
          findings: inv.findings_json,
          failure: inv.failure,
          fix: inv.fix_json,
        }),
      );
    const trigger: { kind: TriggerKind; reference?: string } = { kind: row.trigger_kind };
    if (row.trigger_ref) trigger.reference = row.trigger_ref;
    const request = new RunRequestBuilder()
      .forProject(project)
      .inEnvironment(row.environment)
      .withProblem(row.problem)
      .triggeredBy(trigger)
      .usingModel(row.model)
      .withSandbox(row.sandbox)
      .inMode(row.mode)
      .withEffort(row.effort)
      .build();
    return Run.restore({
      id: row.id,
      request,
      createdAt: new Date(row.created_at),
      status: row.status,
      triage: row.triage_json,
      triageSessionId: row.triage_session_id,
      chatSessionId: row.chat_session_id,
      brief: row.brief_json,
      rca: row.rca_json,
      failure: row.failure,
      investigations,
    });
  }

  /** Your sandbox answer on the most recent other run of the project (pre-selects the chat question). */
  lastSandboxChoice(projectId: string, excludeRunId: string): boolean | null {
    const row = this.db.get(
      `SELECT sandbox FROM runs WHERE project_id = :project AND id != :exclude AND status != 'awaitingSandboxChoice'
       ORDER BY created_at DESC LIMIT 1`,
      z.object({ sandbox: z.number() }),
      { project: projectId, exclude: excludeRunId },
    );
    return row ? row.sandbox === 1 : null;
  }

  /** Runs that were active when the app stopped can't continue: mark them failed on startup. */
  failInterrupted(reason: string): number {
    // A fix cut short leaves the RCA valid: the run goes back to succeeded (that repo's fix report is not saved).
    this.db.run(`UPDATE runs SET status = 'succeeded', updated_at = :at WHERE status = 'fixing'`, {
      at: this.clock.now().toISOString(),
    });
    const active = this.db.all(
      `SELECT id FROM runs WHERE status NOT IN ('succeeded', 'failed', 'stopped', 'timedOut')`,
      z.object({ id: z.string() }),
    );
    for (const { id } of active) {
      this.db.run(`UPDATE runs SET status = 'failed', failure = :reason, updated_at = :at WHERE id = :id`, {
        id,
        reason,
        at: this.clock.now().toISOString(),
      });
    }
    return active.length;
  }

  /** Just the run ids of a project, without parsing the rows — safe to call even if a stored run row is malformed. */
  idsForProject(projectId: string): string[] {
    return this.db
      .all("SELECT id FROM runs WHERE project_id = :projectId", idRow, { projectId })
      .map((row) => row.id);
  }

  /** Removes a run and everything hanging off it (events and approvals have no FK, so delete them too). False if it didn't exist. */
  delete(runId: string): boolean {
    const existed = this.db.get("SELECT id FROM runs WHERE id = :id", idRow, { id: runId }) !== null;
    this.db.transaction(() => {
      this.db.run("DELETE FROM approvals WHERE run_id = :id", { id: runId });
      this.db.run("DELETE FROM jira_actions WHERE run_id = :id", { id: runId });
      this.db.run("DELETE FROM run_events WHERE run_id = :id", { id: runId });
      this.db.run("DELETE FROM repo_investigations WHERE run_id = :id", { id: runId });
      this.db.run("DELETE FROM runs WHERE id = :id", { id: runId });
    });
    return existed;
  }
}

const idRow = z.object({ id: z.string() });

// ---------------------------------------------------------------- events

const eventRow = z.object({ seq: z.number(), payload_json: json(runEventDtoSchema) });
export type StoredEventListener = (stored: StoredRunEvent) => void;

/** Append-only event log (Observer of the event bus). Assigns per-run sequence numbers and feeds live streams. */
export class RunEventLog {
  private readonly nextSeq = new Map<string, number>();
  private readonly listeners = new Set<StoredEventListener>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** Drops a deleted run's sequence counter; its rows are already gone. */
  forget(runId: string): void {
    this.nextSeq.delete(runId);
  }

  notify(event: RunEvent): void {
    const dto = TimelineDtoVisitor.toDto(event);
    const seq = this.allocate(dto.runId);
    this.db.run(
      "INSERT INTO run_events (run_id, seq, type, payload_json, created_at) VALUES (:run, :seq, :type, :payload, :at)",
      {
        run: dto.runId,
        seq,
        type: dto.type,
        payload: JSON.stringify(dto),
        at: this.clock.now().toISOString(),
      },
    );
    const stored: StoredRunEvent = { seq, event: dto };
    for (const listener of this.listeners) listener(stored);
  }

  since(runId: string, afterSeq: number): StoredRunEvent[] {
    return this.db
      .all(
        "SELECT seq, payload_json FROM run_events WHERE run_id = :run AND seq > :after ORDER BY seq",
        eventRow,
        {
          run: runId,
          after: afterSeq,
        },
      )
      .map((row) => ({ seq: row.seq, event: row.payload_json }));
  }

  /** Runs whose last Lead answer started and never ended: the app stopped while the Lead was answering. */
  openLeadTurns(): string[] {
    return this.db
      .all(
        `SELECT run_id FROM run_events e
          WHERE type = 'leadTurnStarted'
            AND seq = (SELECT MAX(seq) FROM run_events
                        WHERE run_id = e.run_id AND type IN ('leadTurnStarted', 'leadTurnEnded'))`,
        z.object({ run_id: z.string() }),
      )
      .map((row) => row.run_id);
  }

  subscribe(listener: StoredEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private allocate(runId: string): number {
    const current =
      this.nextSeq.get(runId) ??
      (this.db.get(
        "SELECT COALESCE(MAX(seq), 0) AS max FROM run_events WHERE run_id = :run",
        z.object({ max: z.number() }),
        {
          run: runId,
        },
      )?.max ?? 0) + 1;
    this.nextSeq.set(runId, current + 1);
    return current;
  }
}

// ---------------------------------------------------------------- approvals

const approvalRow = z
  .object({
    snapshot_json: json(approvalDtoSchema),
    // Jira drafts only (LEFT JOIN jira_actions): where the approved write stands.
    action_state: z.enum(JIRA_ACTION_STATES).nullable(),
    action_issue_key: z.string().nullable(),
    action_attempts: z.number().nullable(),
    action_detail: z.string().nullable(),
    action_sent_at: z.string().nullable(),
  })
  .transform((row): ApprovalDto =>
    row.action_state === null || row.action_issue_key === null
      ? row.snapshot_json
      : {
          ...row.snapshot_json,
          jiraAction: {
            state: row.action_state,
            issueKey: row.action_issue_key,
            attempts: row.action_attempts ?? 0,
            detail: row.action_detail,
            sentAt: row.action_sent_at,
          },
        },
  );

const APPROVAL_SELECT = `SELECT a.snapshot_json, j.state AS action_state, j.issue_key AS action_issue_key,
    j.attempts AS action_attempts, j.detail AS action_detail, j.sent_at AS action_sent_at
  FROM approvals a LEFT JOIN jira_actions j ON j.approval_id = a.id`;

export interface ApprovalListFilter {
  readonly status?: ApprovalSnapshot["status"];
  readonly runId?: string;
  /** Only these kinds (e.g. the Jira drafts). */
  readonly kinds?: readonly ApprovalSnapshot["kind"][];
}

export class SqliteApprovalStore implements ApprovalStore {
  constructor(private readonly db: Database) {}

  save(approval: ApprovalSnapshot): void {
    this.db.run(
      `INSERT INTO approvals (id, run_id, kind, tool_name, status, snapshot_json, created_at, decided_at)
       VALUES (:id, :run, :kind, :tool, :status, :snapshot, :created, :decided)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, snapshot_json = excluded.snapshot_json,
         decided_at = excluded.decided_at`,
      {
        id: approval.id,
        run: approval.runId,
        kind: approval.kind,
        tool: approval.toolName,
        status: approval.status,
        snapshot: JSON.stringify(approval),
        created: approval.createdAt,
        decided: approval.decidedAt,
      },
    );
  }

  list(filter: ApprovalListFilter): ApprovalDto[] {
    return this.db.all(
      `${APPROVAL_SELECT}
       WHERE (:status IS NULL OR a.status = :status) AND (:run IS NULL OR a.run_id = :run)
         AND (:kinds IS NULL OR a.kind IN (SELECT value FROM json_each(:kinds)))
       ORDER BY a.created_at DESC LIMIT 200`,
      approvalRow,
      {
        status: filter.status ?? null,
        run: filter.runId ?? null,
        kinds: filter.kinds ? JSON.stringify(filter.kinds) : null,
      },
    );
  }

  get(id: string): ApprovalDto | null {
    return this.db.get(`${APPROVAL_SELECT} WHERE a.id = :id`, approvalRow, { id });
  }
}

// ---------------------------------------------------------------- audit

export interface AuditEntry {
  readonly actor: string;
  readonly command: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly outcome: string;
}

export class AuditLog {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  record(entry: AuditEntry): void {
    this.db.run(
      "INSERT INTO audit_log (at, actor, command, payload_json, outcome) VALUES (:at, :actor, :command, :payload, :outcome)",
      {
        at: this.clock.now().toISOString(),
        actor: entry.actor,
        command: entry.command,
        payload: JSON.stringify(entry.payload),
        outcome: entry.outcome,
      },
    );
  }
}

// ---------------------------------------------------------------- settings

const settingsRow = z.object({ value_json: json(appSettingsSchema) });

export class SettingsStore {
  constructor(
    private readonly db: Database,
    private readonly defaults: AppSettings,
  ) {}

  get(): AppSettings {
    return (
      this.db.get("SELECT value_json FROM settings WHERE key = 'app'", settingsRow)?.value_json ??
      this.defaults
    );
  }

  save(settings: AppSettings): void {
    this.db.run(
      `INSERT INTO settings (key, value_json) VALUES ('app', :value)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
      { value: JSON.stringify(settings) },
    );
  }
}

// ---------------------------------------------------------------- health notices

const healthNoticeRow = z.object({
  id: z.number(),
  kind: z.enum(HEALTH_NOTICE_KINDS),
  detail: z.string(),
  created_at: z.string(),
});

/** Operational notices for the user (e.g. a crash), shown in the dashboard until dismissed. */
export class HealthNoticeStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  record(kind: HealthNotice["kind"], detail: string): void {
    this.db.run("INSERT INTO health_notices (kind, detail, created_at) VALUES (:kind, :detail, :at)", {
      kind,
      detail,
      at: this.clock.now().toISOString(),
    });
  }

  active(): HealthNotice[] {
    return this.db
      .all(
        "SELECT id, kind, detail, created_at FROM health_notices WHERE dismissed = 0 ORDER BY created_at DESC LIMIT 20",
        healthNoticeRow,
      )
      .map((row) => ({ id: row.id, kind: row.kind, detail: row.detail, createdAt: row.created_at }));
  }

  dismiss(id: number): void {
    this.db.run("UPDATE health_notices SET dismissed = 1 WHERE id = :id", { id });
  }
}
