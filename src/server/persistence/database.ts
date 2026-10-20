import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { z } from "zod";
import { ValidationError } from "../core/errors.js";
import { FIX_MEMORY_TABLE_SQL, FORGET_INCONCLUSIVE_SQL, indexExistingRuns } from "../memory/fix-memory.js";
import { SKILLS_TABLES_SQL, SKILL_LISTINGS_SQL, SKILL_TREES_SQL } from "../skills/skill-catalog.js";
import { migrateProjectUrls } from "./migrations/project-urls.js";
import { dropEnvironmentSites } from "./migrations/drop-environment-sites.js";

/** Ordered, append-only schema migrations. Never edit an applied one: add a new version. */
type Migration =
  | { readonly version: number; readonly sql: string }
  /** For JSON-document changes that plain SQL expresses badly; runs inside the same transaction. */
  | { readonly version: number; readonly apply: (db: DatabaseSync) => void };

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        definition_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        mode TEXT NOT NULL,
        model TEXT NOT NULL,
        sandbox INTEGER NOT NULL,
        trigger_kind TEXT NOT NULL,
        trigger_ref TEXT,
        problem TEXT NOT NULL,
        status TEXT NOT NULL,
        triage_session_id TEXT,
        triage_json TEXT,
        rca_json TEXT,
        failure TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX runs_by_project ON runs (project_id, created_at DESC);
      CREATE TABLE repo_investigations (
        run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        repo_id TEXT NOT NULL,
        specialist TEXT NOT NULL,
        focus TEXT NOT NULL,
        cwd TEXT NOT NULL,
        session_id TEXT,
        status TEXT NOT NULL,
        findings_json TEXT,
        failure TEXT,
        PRIMARY KEY (run_id, repo_id)
      );
      CREATE TABLE run_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      );
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX approvals_by_status ON approvals (status, created_at);
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        command TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        outcome TEXT NOT NULL
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `ALTER TABLE runs ADD COLUMN brief_json TEXT;`,
  },
  { version: 3, apply: migrateProjectUrls },
  {
    // One local account (Touch ID passkeys + password backup), and sign-in sessions stored only as hashes.
    version: 4,
    sql: `
      CREATE TABLE account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        webauthn_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE passkeys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL,
        transports_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `,
  },
  {
    // Data sources per project environment. Secrets live in the Keychain; only "saved at" is stored here.
    version: 5,
    sql: `
      CREATE TABLE data_sources (
        project_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, environment, id)
      );
      CREATE TABLE credential_status (
        account TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // Servers: the SSH host key you trusted, and the log targets agents may read. Set by their own endpoints, so
    // editing a source's settings never drops them.
    version: 6,
    sql: `
      ALTER TABLE data_sources ADD COLUMN host_key TEXT;
      ALTER TABLE data_sources ADD COLUMN log_targets_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    // Past-fix memory: full-text index over finished RCAs (FTS5), filled with the RCAs saved so far.
    version: 7,
    apply: (db) => {
      db.exec(FIX_MEMORY_TABLE_SQL);
      indexExistingRuns(db);
    },
  },
  {
    // SSH keys saved once and used by many servers. The key itself lives in the Keychain.
    version: 8,
    sql: `
      CREATE TABLE ssh_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_type TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    // Two run modes, Manual and Auto (PLAN §9.6): every older mode becomes Manual. Model effort per run (§9.7).
    version: 9,
    sql: `
      UPDATE runs SET mode = 'manual';
      ALTER TABLE runs ADD COLUMN effort TEXT;
      UPDATE settings SET value_json = json_set(value_json, '$.defaultMode', 'manual') WHERE key = 'app';
    `,
  },
  {
    // Code fixes (PLAN §10d): the latest fix report per repo of a run.
    version: 10,
    sql: `ALTER TABLE repo_investigations ADD COLUMN fix_json TEXT;`,
  },
  {
    // Online debugging skills (PLAN §10c): installed skills pinned to a commit, and agents' suggestions.
    version: 11,
    sql: SKILLS_TABLES_SQL,
  },
  {
    // Each skill source's latest listing, so Find doesn't re-read every SKILL.md after a restart.
    version: 12,
    sql: SKILL_LISTINGS_SQL,
  },
  {
    // Git trees per skill source and commit: a review then needs no GitHub API request.
    version: 13,
    sql: SKILL_TREES_SQL,
  },
  { version: 14, apply: dropEnvironmentSites },
  {
    // A short title written by Claude when the run starts (P4d); the RCA's title wins once there is one.
    version: 15,
    sql: `ALTER TABLE runs ADD COLUMN title TEXT;`,
  },
  {
    // Your chat with a finished run's Lead: its own compact session, apart from the investigation's (P4d).
    version: 16,
    sql: `ALTER TABLE runs ADD COLUMN chat_session_id TEXT;`,
  },
  {
    // Agents read any log on a server (your call, 2026-10-18): no list of chosen log targets any more.
    version: 17,
    sql: `ALTER TABLE data_sources DROP COLUMN log_targets_json;`,
  },
  {
    // What agents learned from an API provider's docs, shared by every project using that provider.
    version: 18,
    sql: `
      CREATE TABLE api_docs (
        provider TEXT PRIMARY KEY,
        notes TEXT NOT NULL,
        key_as_json TEXT,
        saved_at TEXT NOT NULL
      );
    `,
  },
  {
    // A provider's API address, found by an agent in its docs and confirmed by you in chat.
    version: 19,
    sql: `ALTER TABLE api_docs ADD COLUMN base_url TEXT;`,
  },
  {
    // Hosts you confirmed in chat: the only places kms_fetch may send a decrypted credential.
    version: 20,
    sql: `
      CREATE TABLE kms_hosts (
        project_id TEXT NOT NULL,
        host TEXT NOT NULL,
        confirmed_at TEXT NOT NULL,
        PRIMARY KEY (project_id, host)
      );
    `,
  },
  {
    // Operational notices for you (e.g. "Tracewise restarted after a crash"), shown until you dismiss them.
    version: 21,
    sql: `
      CREATE TABLE health_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    // App credentials an agent may use during a run, per project + environment (PLAN §9.5). The secret value
    // (token or password) lives in the Keychain; only its label, kind and username are here.
    version: 22,
    sql: `
      CREATE TABLE project_credentials (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        username TEXT,
        host TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    // Approve-only Jira writes (PLAN §9.3): each Jira draft's approval has one row here. `state` moves
    // drafted → sending → sent | failed by a conditional UPDATE, so one approval writes at most once per click.
    version: 23,
    sql: `
      CREATE TABLE jira_actions (
        approval_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        issue_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        detail TEXT,
        sent_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX jira_actions_by_run ON jira_actions (run_id, purpose);
    `,
  },
  {
    // The Jira statuses drafted for a run are fixed (In Progress / In Review), no longer a setting: strict parsing
    // would refuse settings saved with the old status map.
    version: 24,
    sql: `UPDATE settings SET value_json = json_remove(value_json, '$.jiraStatusMap') WHERE key = 'app';`,
  },
  {
    // A login credential's login recipe (PLAN §9.5): how Tracewise logs in server-side. No secret in it; null until
    // an agent proposes one and you approve it.
    version: 25,
    sql: `ALTER TABLE project_credentials ADD COLUMN login_json TEXT;`,
  },
  {
    // Your note on what a data source needs from your network (e.g. "Needs WireGuard"), shown when it's unreachable.
    version: 26,
    sql: `ALTER TABLE data_sources ADD COLUMN network_hint TEXT;`,
  },
  {
    // Fix memory keeps only RCAs that found a root cause: inconclusive ones indexed before that are dropped.
    version: 27,
    sql: FORGET_INCONCLUSIVE_SQL,
  },
];

export type SqlParams = Readonly<Record<string, SQLInputValue>>;

/** The single SQLite connection (Singleton, created only in the composition root). */
export class Database {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  /** @returns how many rows the statement changed (a conditional UPDATE's claim succeeded when it's 1). */
  run(sql: string, params: SqlParams = {}): number {
    return Number(this.db.prepare(sql).run(params).changes);
  }

  /** Reads rows and validates each one, so callers get typed data, never `any`. */
  all<TRow>(sql: string, schema: z.ZodType<TRow>, params: SqlParams = {}): TRow[] {
    return this.db
      .prepare(sql)
      .all(params)
      .map((row) => this.parse(schema, row));
  }

  get<TRow>(sql: string, schema: z.ZodType<TRow>, params: SqlParams = {}): TRow | null {
    const row = this.db.prepare(sql).get(params);
    return row === undefined ? null : this.parse(schema, row);
  }

  transaction<TResult>(work: () => TResult): TResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private parse<TRow>(schema: z.ZodType<TRow>, row: unknown): TRow {
    const parsed = schema.safeParse({ ...(row as object) });
    if (!parsed.success) throw new ValidationError(`Unexpected database row: ${parsed.error.message}`);
    return parsed.data;
  }

  private migrate(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    const applied = new Set(
      this.db
        .prepare("SELECT version FROM schema_migrations")
        .all()
        .map((row) => Number(row["version"])),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.transaction(() => {
        if ("sql" in migration) this.db.exec(migration.sql);
        else migration.apply(this.db);
        this.db
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
      });
    }
  }
}
