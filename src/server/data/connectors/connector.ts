import { z } from "zod";
import type { EnvironmentKind } from "../../../shared/constants.js";
import {
  DATA_SOURCE_LABELS,
  type DataSourceConfig,
  type DataSourceKind,
  hasRequiredSecrets,
} from "../../../shared/schemas/data-source.js";
import type { StoredDataSource } from "../../persistence/data-source-store.js";
import type { DataTool } from "../data-tools.js";
import type { FixPreview } from "../fix-actions.js";
import { PiiMasker } from "../pii-masker.js";
import type { OpenConnection, RunConnections } from "../run-connections.js";
import { type SourceRef, SourceUnreachableError, unreachableCode, withDeadline } from "../source-health.js";

/**
 * How long a data tool waits for a connection: above the connectors' own connect timeouts (10 s), so theirs usually
 * answer first, but a hang with none (a TLS handshake that never completes) still ends.
 */
export const CONNECT_DEADLINE_MS = 15_000;

/** Opens a connection within `ms`; one that arrives late is closed. */
export const openWithin = <H>(
  open: () => Promise<OpenConnection<H>>,
  ms: number,
): Promise<OpenConnection<H>> =>
  withDeadline(open(), ms, (late) => {
    void late.close().catch(() => undefined);
  });

export type SourceOf<K extends DataSourceKind> = StoredDataSource & {
  readonly config: Extract<DataSourceConfig, { kind: K }>;
};

export interface ConnectionTestResult {
  readonly ok: boolean;
  /** One line about what was reached (version, user, database). */
  readonly summary: string;
  /** E.g. "this production user can write": read-only is still enforced, but a read-only user is safer. */
  readonly warnings: readonly string[];
  /** Servers: a host key to confirm (first connection) or that changed. */
  readonly hostKey?: { readonly fingerprint: string; readonly changed: boolean };
}

/** The server presented a host key you haven't trusted (or a different one): nothing was sent to it. */
export class UntrustedHostKeyError extends Error {
  constructor(
    readonly fingerprint: string,
    readonly changed: boolean,
  ) {
    super(
      changed
        ? `The server's host key changed (now ${fingerprint}). If the server was rebuilt, trust the new key; otherwise someone may be intercepting the connection.`
        : `Confirm this server's host key before connecting: ${fingerprint}.`,
    );
  }
}

export interface ToolScope {
  readonly environment: EnvironmentKind;
}

/**
 * One operation on one kind of source. Inputs never include credentials. Read-only, unless it has a `preview`: then
 * it's a fix action, which runs only after the user approves that preview (never in production); or a `confirm`:
 * then it changes Tracewise's own settings after the user confirms (any environment).
 */
export interface SourceToolSpec<H> {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodObject;
  readonly preview?: (args: Record<string, unknown>) => FixPreview;
  /** A confirmation: changes Tracewise's own settings after you confirm (gets the arguments, `source` included). */
  readonly confirm?: (args: Record<string, unknown>) => string;
  /**
   * False for a read that isn't evidence about the system (e.g. Tracewise's own API notes): it's never served from the
   * run's evidence ledger. Every other read-only tool is.
   */
  readonly evidence?: false;
  run(handle: H, args: Record<string, unknown>, scope: ToolScope): Promise<unknown>;
}

/** Declares one tool with full types from its handle (keeps every tool function explicitly typed). */
export const sourceTool = <H>(spec: SourceToolSpec<H>): SourceToolSpec<H> => spec;

/** Strategy per data source kind: how to connect, how to test, and which read-only tools it offers. */
export interface Connector<K extends DataSourceKind, H> {
  readonly kind: K;
  open(
    source: SourceOf<K>,
    secrets: Readonly<Record<string, string>>,
    scope: ToolScope,
  ): Promise<OpenConnection<H>>;
  test(handle: H, scope: ToolScope): Promise<ConnectionTestResult>;
  readonly tools: readonly SourceToolSpec<H>[];
}

const isKind = <K extends DataSourceKind>(source: StoredDataSource, kind: K): source is SourceOf<K> =>
  source.config.kind === kind;

const settingsPii = (
  config: DataSourceConfig,
): { readonly maskPii: boolean; readonly piiFields: readonly string[] } | null =>
  "maskPii" in config.settings ? config.settings : null;

export const missingSecrets = (
  source: StoredDataSource,
  secrets: Readonly<Record<string, string>>,
): boolean => !hasRequiredSecrets(source.config.kind, (field) => Boolean(secrets[field]));

/** What a reachability record needs to know about a source. */
export const sourceRef = (source: StoredDataSource): SourceRef => ({
  id: source.id,
  name: source.name,
  kind: source.config.kind,
  networkHint: source.networkHint,
});

/** A fix action's preview, naming the source it runs on. */
const onSource =
  (preview: (args: Record<string, unknown>) => FixPreview) =>
  (raw: unknown): FixPreview => {
    const args = raw as Record<string, unknown> & { readonly source: string };
    const shown = preview(args);
    return { ...shown, action: `${shown.action} on ${args.source}` };
  };

/**
 * Turns a connector's tools into agent tools: the agent names a source; the wrapper finds it in this run's
 * environment, reuses the run's connection, masks PII (always in production) and returns JSON.
 */
export const connectorTools = <K extends DataSourceKind, H>(
  connector: Connector<K, H>,
  connections: RunConnections,
): DataTool[] =>
  connector.tools.map((spec) => ({
    name: spec.name,
    description: spec.description,
    input: spec.input.extend({
      source: z
        .string()
        .min(1)
        .describe(`Name of a ${DATA_SOURCE_LABELS[connector.kind]} source from data_sources_list`),
    }),
    ...(spec.preview ? { preview: onSource(spec.preview) } : {}),
    ...(spec.confirm ? { confirm: spec.confirm as (args: unknown) => string } : {}),
    evidence: spec.evidence ?? (!spec.preview && !spec.confirm),
    sourceKind: connector.kind,
    run: async (raw, context) => {
      const args = raw as Record<string, unknown> & { readonly source: string };
      const source = context.sources.find((s) => s.id === args.source);
      if (!source || !isKind(source, connector.kind)) {
        throw new Error(
          `No ${DATA_SOURCE_LABELS[connector.kind]} source named "${args.source}" in ${context.environment}. Use data_sources_list.`,
        );
      }
      const secrets = await context.secretsFor(source);
      if (missingSecrets(source, secrets)) throw new Error(`"${source.id}" has no saved credentials yet.`);
      const scope: ToolScope = { environment: context.environment };
      const value = await connections
        .use(context.runId, `${source.projectId}|${source.environment}|${source.id}`, () =>
          openWithin(() => connector.open(source, secrets, scope), CONNECT_DEADLINE_MS),
        )
        .then((handle) => spec.run(handle, args, scope))
        .catch((error: unknown) => {
          // Can't reach it at all: a precondition (often the user's VPN), not something to investigate.
          const code = unreachableCode(error);
          throw code ? new SourceUnreachableError(sourceRef(source), code) : error;
        });
      const pii = settingsPii(source.config);
      const masked =
        pii && (pii.maskPii || context.environment === "production")
          ? new PiiMasker(pii.piiFields).mask(value)
          : value;
      return JSON.stringify(masked, null, 2);
    },
  }));

/** A connector's "Test connection", with its types closed over, so testers of every kind fit in one list. */
export interface SourceTester {
  readonly kind: DataSourceKind;
  test(
    source: StoredDataSource,
    secrets: Readonly<Record<string, string>>,
    scope: ToolScope,
  ): Promise<ConnectionTestResult>;
}

export const testerFor = <K extends DataSourceKind, H>(connector: Connector<K, H>): SourceTester => ({
  kind: connector.kind,
  test: async (source, secrets, scope) => {
    if (!isKind(source, connector.kind))
      throw new Error(`Not a ${DATA_SOURCE_LABELS[connector.kind]} source.`);
    const opened = await connector.open(source, secrets, scope);
    try {
      return await connector.test(opened.handle, scope);
    } finally {
      await opened.close().catch(() => undefined);
    }
  },
});
