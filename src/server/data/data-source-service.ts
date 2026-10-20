import type { EnvironmentKind } from "../../shared/constants.js";
import {
  PROJECT_SCOPE,
  type CredentialStatus,
  DATA_SOURCE_LABELS,
  type DataSourceScope,
  type DataSourceConfig,
  type DataSourceDto,
  SECRET_FIELDS,
  type SaveDataSourceRequest,
  hasRequiredSecrets,
  kindFitsScope,
  knownProvider,
  providerLabel,
} from "../../shared/schemas/data-source.js";
import { uniqueSlug } from "../../shared/slug.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import { type SecretStore, decodeMultiline, encodeMultiline } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { DataSourceStore, StoredDataSource } from "../persistence/data-source-store.js";

/** Saved SSH keys a server source can pick instead of storing its own (Settings → SSH keys). */
export interface SshKeyLookup {
  exists(id: string): boolean;
  secretsFor(id: string): Promise<Readonly<Record<string, string>> | null>;
}

/** API addresses agents found in the docs and you confirmed in chat (shared per provider). */
export interface ApiAddressLookup {
  addressOf(provider: string): string | null;
}

/** Fields a saved SSH key provides in place of the server's own. */
const SHARED_KEY_FIELDS: ReadonlySet<string> = new Set(["privateKey", "passphrase"]);

/** Multi-line secrets (private keys, kubeconfigs) are stored base64-encoded: one line per Keychain value. */
const isMultiline = (source: StoredDataSource, field: string): boolean =>
  SECRET_FIELDS[source.config.kind].some((spec) => spec.field === field && spec.multiline === true);

const sharedKeyOf = (source: StoredDataSource): string | null =>
  source.config.kind === "server" ? source.config.settings.sshKeyId : null;

export interface ProjectLookup {
  get(projectId: string): { environment(kind: EnvironmentKind): unknown } | null;
}

/** Keychain account for one secret field: `<project>/<environment>/<source>/<field>`. */
const account = (source: Pick<StoredDataSource, "projectId" | "environment" | "id">, field: string): string =>
  `${source.projectId}/${source.environment}/${source.id}/${field}`;

/** An empty network note is no note. */
const noteOrNull = (note: string | undefined): string | null =>
  note === undefined || note === "" ? null : note;

/** A server's host key belongs to its address: a new host or port must be trusted again. */
const sameAddress = (a: DataSourceConfig, b: DataSourceConfig): boolean =>
  a.kind !== "server" ||
  b.kind !== "server" ||
  (a.settings.host === b.settings.host && a.settings.port === b.settings.port);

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
    private readonly sshKeys: SshKeyLookup,
    private readonly apiAddresses: ApiAddressLookup,
  ) {}

  list(projectId: string): DataSourceDto[] {
    this.requireProject(projectId);
    return this.store.list(projectId).map((source) => this.toDto(source));
  }

  /** The sources one run may use: its environment's, then the project's (APIs). */
  forEnvironment(projectId: string, environment: EnvironmentKind): StoredDataSource[] {
    return [...this.store.list(projectId, environment), ...this.store.list(projectId, PROJECT_SCOPE)];
  }

  create(projectId: string, environment: DataSourceScope, input: SaveDataSourceRequest): DataSourceDto {
    this.requireScope(projectId, environment);
    if (!kindFitsScope(input.kind, environment)) {
      throw new ValidationError(
        environment === PROJECT_SCOPE
          ? `${DATA_SOURCE_LABELS[input.kind]} sources belong to an environment.`
          : `${DATA_SOURCE_LABELS[input.kind]} sources belong to the whole project, not one environment.`,
      );
    }
    const taken = new Set(this.store.list(projectId, environment).map((s) => s.id));
    const id = uniqueSlug(input.name, taken);
    if (!id) throw new ValidationError("Use at least one letter or digit in the name.");
    this.requireSavedKey(input);
    const { name, networkHint, ...config } = input;
    const source: StoredDataSource = {
      projectId,
      environment,
      id,
      name,
      config,
      hostKey: null,
      networkHint: noteOrNull(networkHint),
    };
    this.store.save(source, this.clock.now());
    return this.toDto(source);
  }

  update(
    projectId: string,
    environment: DataSourceScope,
    id: string,
    input: SaveDataSourceRequest,
  ): DataSourceDto {
    const existing = this.require(projectId, environment, id);
    if (existing.config.kind !== input.kind) throw new ValidationError("A data source's kind can't change.");
    this.requireSavedKey(input);
    const { name, networkHint, ...config } = input;
    const moved = !sameAddress(existing.config, config);
    const source: StoredDataSource = {
      ...existing,
      name,
      config,
      hostKey: moved ? null : existing.hostKey,
      networkHint: noteOrNull(networkHint),
    };
    this.store.save(source, this.clock.now());
    if (moved) this.store.setHostKey(source, null);
    return this.toDto(source);
  }

  /** You confirmed this fingerprint is your server's (shown by Test connection). */
  pinHostKey(
    projectId: string,
    environment: DataSourceScope,
    id: string,
    fingerprint: string,
  ): DataSourceDto {
    const source = this.requireServer(projectId, environment, id);
    this.store.setHostKey(source, fingerprint);
    return this.toDto({ ...source, hostKey: fingerprint });
  }

  async remove(projectId: string, environment: DataSourceScope, id: string): Promise<void> {
    const source = this.require(projectId, environment, id);
    await Promise.all(SECRET_FIELDS[source.config.kind].map(({ field }) => this.clear(source, field)));
    this.store.delete(projectId, environment, id);
  }

  async saveCredential(
    projectId: string,
    environment: DataSourceScope,
    id: string,
    field: string,
    value: string,
  ): Promise<DataSourceDto> {
    const source = this.require(projectId, environment, id);
    this.requireField(source, field);
    await this.secrets.set(
      account(source, field),
      isMultiline(source, field) ? encodeMultiline(value) : value,
    );
    this.store.markCredentialSaved(account(source, field), this.clock.now());
    return this.toDto(source);
  }

  async clearCredential(
    projectId: string,
    environment: DataSourceScope,
    id: string,
    field: string,
  ): Promise<DataSourceDto> {
    const source = this.require(projectId, environment, id);
    this.requireField(source, field);
    await this.clear(source, field);
    return this.toDto(source);
  }

  find(projectId: string, environment: DataSourceScope, id: string): StoredDataSource {
    return this.require(projectId, environment, id);
  }

  /**
   * Server-side only: the secret values a connector needs. A server using a saved SSH key gets that key (and its
   * passphrase) in place of its own.
   */
  async secretsFor(source: StoredDataSource): Promise<Readonly<Record<string, string>>> {
    const entries = await Promise.all(
      SECRET_FIELDS[source.config.kind].map(async ({ field }) => {
        const stored = await this.secrets.get(account(source, field));
        if (stored === null) return null;
        return [field, isMultiline(source, field) ? decodeMultiline(stored) : stored] as const;
      }),
    );
    const own = Object.fromEntries(entries.filter((entry) => entry !== null));
    const keyId = sharedKeyOf(source);
    if (!keyId) return own;
    const shared = (await this.sshKeys.secretsFor(keyId)) ?? {};
    const rest = Object.fromEntries(Object.entries(own).filter(([field]) => !SHARED_KEY_FIELDS.has(field)));
    return { ...rest, ...shared };
  }

  private toDto(source: StoredDataSource): DataSourceDto {
    const fields = SECRET_FIELDS[source.config.kind];
    const credentials: Record<string, CredentialStatus> = {};
    for (const { field } of fields) {
      const updatedAt = this.store.credentialSavedAt(account(source, field));
      credentials[field] = { saved: updatedAt !== null, updatedAt };
    }
    return {
      id: source.id,
      name: source.name,
      environment: source.environment,
      credentials,
      ready: hasRequiredSecrets(
        source.config.kind,
        (field) =>
          (credentials[field]?.saved ?? false) || (SHARED_KEY_FIELDS.has(field) && this.usesSavedKey(source)),
      ),
      hostKey: source.hostKey,
      apiAddress: this.apiAddressOf(source.config),
      networkHint: source.networkHint,
      ...source.config,
    };
  }

  private apiAddressOf(config: DataSourceConfig): string | null {
    if (config.kind !== "api") return null;
    const provider = providerLabel(config.settings);
    return knownProvider(provider)?.baseUrl ?? this.apiAddresses.addressOf(provider);
  }

  private requireSavedKey(input: SaveDataSourceRequest): void {
    if (input.kind === "server" && input.settings.sshKeyId && !this.sshKeys.exists(input.settings.sshKeyId)) {
      throw new ValidationError("That SSH key isn't saved any more. Pick another one.");
    }
  }

  private usesSavedKey(source: StoredDataSource): boolean {
    const keyId = sharedKeyOf(source);
    return keyId !== null && this.sshKeys.exists(keyId);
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

  private require(projectId: string, environment: DataSourceScope, id: string): StoredDataSource {
    const source = this.store.get(projectId, environment, id);
    if (!source) throw new NotFoundError(`No data source ${id} in ${environment}.`);
    return source;
  }

  private requireServer(projectId: string, environment: DataSourceScope, id: string): StoredDataSource {
    const source = this.require(projectId, environment, id);
    if (source.config.kind !== "server")
      throw new ValidationError("Only servers have host keys and log targets.");
    return source;
  }

  private requireProject(projectId: string): void {
    if (!this.projects.get(projectId)) throw new NotFoundError(`No project ${projectId}.`);
  }

  private requireScope(projectId: string, scope: DataSourceScope): void {
    const project = this.projects.get(projectId);
    if (!project) throw new NotFoundError(`No project ${projectId}.`);
    if (scope !== PROJECT_SCOPE) project.environment(scope);
  }
}
