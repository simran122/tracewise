import type { EnvironmentKind } from "../../shared/constants.js";
import {
  type CredentialStatus,
  type DataSourceDto,
  SECRET_FIELDS,
  type SaveDataSourceRequest,
} from "../../shared/schemas/data-source.js";
import { uniqueSlug } from "../../shared/slug.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { SecretStore } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { DataSourceStore, StoredDataSource } from "../persistence/data-source-store.js";

export interface ProjectLookup {
  get(projectId: string): { environment(kind: EnvironmentKind): unknown } | null;
}

/** Keychain account for one secret field: `<project>/<environment>/<source>/<field>`. */
const account = (source: Pick<StoredDataSource, "projectId" | "environment" | "id">, field: string): string =>
  `${source.projectId}/${source.environment}/${source.id}/${field}`;

/**
 * Data sources and their write-only credentials. Secrets go straight to the SecretStore (Keychain) and are only
 * ever read back inside the server, by connectors (PLAN §9.5). No API returns a secret value.
 */
export class DataSourceService {
  constructor(
    private readonly store: DataSourceStore,
    private readonly secrets: SecretStore,
    private readonly projects: ProjectLookup,
    private readonly clock: Clock,
  ) {}

  list(projectId: string): DataSourceDto[] {
    this.requireProject(projectId);
    return this.store.list(projectId).map((source) => this.toDto(source));
  }

  /** The sources one run may use: its project's sources in its environment. */
  forEnvironment(projectId: string, environment: EnvironmentKind): StoredDataSource[] {
    return this.store.list(projectId, environment);
  }

  create(projectId: string, environment: EnvironmentKind, input: SaveDataSourceRequest): DataSourceDto {
    this.requireEnvironment(projectId, environment);
    const taken = new Set(this.store.list(projectId, environment).map((s) => s.id));
    const id = uniqueSlug(input.name, taken);
    if (!id) throw new ValidationError("Use at least one letter or digit in the name.");
    const { name, ...config } = input;
    const source: StoredDataSource = { projectId, environment, id, name, config };
    this.store.save(source, this.clock.now());
    return this.toDto(source);
  }

  update(
    projectId: string,
    environment: EnvironmentKind,
    id: string,
    input: SaveDataSourceRequest,
  ): DataSourceDto {
    const existing = this.require(projectId, environment, id);
    if (existing.config.kind !== input.kind) throw new ValidationError("A data source's kind can't change.");
    const { name, ...config } = input;
    const source: StoredDataSource = { ...existing, name, config };
    this.store.save(source, this.clock.now());
    return this.toDto(source);
  }

  async remove(projectId: string, environment: EnvironmentKind, id: string): Promise<void> {
    const source = this.require(projectId, environment, id);
    await Promise.all(SECRET_FIELDS[source.config.kind].map(({ field }) => this.clear(source, field)));
    this.store.delete(projectId, environment, id);
  }

  async saveCredential(
    projectId: string,
    environment: EnvironmentKind,
    id: string,
    field: string,
    value: string,
  ): Promise<DataSourceDto> {
    const source = this.require(projectId, environment, id);
    this.requireField(source, field);
    await this.secrets.set(
      account(source, field),
      field === "privateKey" ? Buffer.from(value).toString("base64") : value,
    );
    this.store.markCredentialSaved(account(source, field), this.clock.now());
    return this.toDto(source);
  }

  async clearCredential(
    projectId: string,
    environment: EnvironmentKind,
    id: string,
    field: string,
  ): Promise<DataSourceDto> {
    const source = this.require(projectId, environment, id);
    this.requireField(source, field);
    await this.clear(source, field);
    return this.toDto(source);
  }

  find(projectId: string, environment: EnvironmentKind, id: string): StoredDataSource {
    return this.require(projectId, environment, id);
  }

  /** Server-side only: the secret values a connector needs. Never sent to an agent or a browser. */
  async secretsFor(source: StoredDataSource): Promise<Readonly<Record<string, string>>> {
    const entries = await Promise.all(
      SECRET_FIELDS[source.config.kind].map(async ({ field }) => {
        const stored = await this.secrets.get(account(source, field));
        if (stored === null) return null;
        return [
          field,
          field === "privateKey" ? Buffer.from(stored, "base64").toString("utf8") : stored,
        ] as const;
      }),
    );
    return Object.fromEntries(entries.filter((entry) => entry !== null));
  }

  private toDto(source: StoredDataSource): DataSourceDto {
    const fields = SECRET_FIELDS[source.config.kind];
    const credentials: Record<string, CredentialStatus> = {};
    for (const { field } of fields) {
      const updatedAt = this.store.credentialSavedAt(account(source, field));
      credentials[field] = { saved: updatedAt !== null, updatedAt };
    }
    const required = fields.filter((f) => f.required);
    // Servers need a key or a password; other kinds need every required field.
    const ready =
      required.length > 0
        ? required.every((f) => credentials[f.field]?.saved)
        : fields.some((f) => credentials[f.field]?.saved);
    return {
      id: source.id,
      name: source.name,
      environment: source.environment,
      credentials,
      ready,
      ...source.config,
    };
  }

  private async clear(source: StoredDataSource, field: string): Promise<void> {
    await this.secrets.delete(account(source, field));
    this.store.clearCredential(account(source, field));
  }

  private requireField(source: StoredDataSource, field: string): void {
    if (!SECRET_FIELDS[source.config.kind].some((spec) => spec.field === field)) {
      throw new ValidationError(`${source.config.kind} sources have no "${field}" credential.`);
    }
  }

  private require(projectId: string, environment: EnvironmentKind, id: string): StoredDataSource {
    const source = this.store.get(projectId, environment, id);
    if (!source) throw new NotFoundError(`No data source ${id} in ${environment}.`);
    return source;
  }

  private requireProject(projectId: string): void {
    if (!this.projects.get(projectId)) throw new NotFoundError(`No project ${projectId}.`);
  }

  private requireEnvironment(projectId: string, environment: EnvironmentKind): void {
    const project = this.projects.get(projectId);
    if (!project) throw new NotFoundError(`No project ${projectId}.`);
    project.environment(environment);
  }
}
