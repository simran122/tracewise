import { z } from "zod";
import { ENVIRONMENT_KINDS, type EnvironmentKind } from "../../shared/constants.js";
import {
  type DataSourceConfig,
  type LogTarget,
  dataSourceConfigSchema,
  logTargetSchema,
} from "../../shared/schemas/data-source.js";
import type { Database } from "./database.js";

export interface StoredDataSource {
  readonly projectId: string;
  readonly environment: EnvironmentKind;
  readonly id: string;
  readonly name: string;
  readonly config: DataSourceConfig;
  /** Servers: the trusted SSH host key fingerprint. */
  readonly hostKey: string | null;
  /** Servers: the log targets agents may read. */
  readonly logTargets: readonly LogTarget[];
}

type SourceRef = Pick<StoredDataSource, "projectId" | "environment" | "id">;

const row = z.object({
  project_id: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  settings_json: z.string(),
  host_key: z.string().nullable(),
  log_targets_json: z.string(),
});

const toSource = (r: z.infer<typeof row>): StoredDataSource => ({
  projectId: r.project_id,
  environment: r.environment,
  id: r.id,
  name: r.name,
  config: dataSourceConfigSchema.parse({ kind: r.kind, settings: JSON.parse(r.settings_json) as unknown }),
  hostKey: r.host_key,
  logTargets: z.array(logTargetSchema).parse(JSON.parse(r.log_targets_json)),
});

const refParams = (ref: SourceRef): Record<string, string> => ({
  project: ref.projectId,
  env: ref.environment,
  id: ref.id,
});

/** Data source definitions (no secrets) and when each secret was last saved. */
export class DataSourceStore {
  constructor(private readonly db: Database) {}

  list(projectId: string, environment?: EnvironmentKind): StoredDataSource[] {
    return this.db
      .all(
        `SELECT * FROM data_sources WHERE project_id = :project AND (:env IS NULL OR environment = :env)
         ORDER BY environment, name`,
        row,
        { project: projectId, env: environment ?? null },
      )
      .map(toSource);
  }

  get(projectId: string, environment: EnvironmentKind, id: string): StoredDataSource | null {
    const found = this.db.get(
      "SELECT * FROM data_sources WHERE project_id = :project AND environment = :env AND id = :id",
      row,
      { project: projectId, env: environment, id },
    );
    return found ? toSource(found) : null;
  }

  save(source: StoredDataSource, now: Date): void {
    this.db.run(
      `INSERT INTO data_sources (project_id, environment, id, kind, name, settings_json, created_at, updated_at)
       VALUES (:project, :env, :id, :kind, :name, :settings, :now, :now)
       ON CONFLICT (project_id, environment, id) DO UPDATE SET
         name = excluded.name, settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
      {
        project: source.projectId,
        env: source.environment,
        id: source.id,
        kind: source.config.kind,
        name: source.name,
        settings: JSON.stringify(source.config.settings),
        now: now.toISOString(),
      },
    );
  }

  setHostKey(ref: SourceRef, fingerprint: string | null): void {
    this.db.run(
      "UPDATE data_sources SET host_key = :key WHERE project_id = :project AND environment = :env AND id = :id",
      { ...refParams(ref), key: fingerprint },
    );
  }

  setLogTargets(ref: SourceRef, targets: readonly LogTarget[]): void {
    this.db.run(
      `UPDATE data_sources SET log_targets_json = :targets
       WHERE project_id = :project AND environment = :env AND id = :id`,
      { ...refParams(ref), targets: JSON.stringify(targets) },
    );
  }

  delete(projectId: string, environment: EnvironmentKind, id: string): void {
    this.db.run("DELETE FROM data_sources WHERE project_id = :project AND environment = :env AND id = :id", {
      project: projectId,
      env: environment,
      id,
    });
  }

  credentialSavedAt(account: string): string | null {
    return (
      this.db.get(
        "SELECT updated_at FROM credential_status WHERE account = :account",
        z.object({ updated_at: z.string() }),
        {
          account,
        },
      )?.updated_at ?? null
    );
  }

  markCredentialSaved(account: string, now: Date): void {
    this.db.run(
      `INSERT INTO credential_status (account, updated_at) VALUES (:account, :now)
       ON CONFLICT (account) DO UPDATE SET updated_at = excluded.updated_at`,
      { account, now: now.toISOString() },
    );
  }

  clearCredential(account: string): void {
    this.db.run("DELETE FROM credential_status WHERE account = :account", { account });
  }
}
