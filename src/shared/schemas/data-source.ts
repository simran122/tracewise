import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../constants.js";

/**
 * Data sources an environment's agents may read: databases, Coroot, servers (logs over SSH), HTTP APIs.
 * Settings are plain config; secret fields are write-only (Keychain) and never returned by any API.
 */
export const DATA_SOURCE_KINDS = [
  "postgres",
  "mongodb",
  "redis",
  "coroot",
  "server",
  "kubernetes",
  "api",
] as const;
export type DataSourceKind = (typeof DATA_SOURCE_KINDS)[number];

/** Where a source is used: one environment's runs, or every run of the project ("project"). */
export const PROJECT_SCOPE = "project";
export const DATA_SOURCE_SCOPES = [...ENVIRONMENT_KINDS, PROJECT_SCOPE] as const;
export type DataSourceScope = (typeof DATA_SOURCE_SCOPES)[number];

/** An API key isn't tied to an environment: API sources are added once per project. */
const KIND_SCOPE: Readonly<Record<DataSourceKind, "environment" | "project">> = {
  postgres: "environment",
  mongodb: "environment",
  redis: "environment",
  coroot: "environment",
  server: "environment",
  kubernetes: "environment",
  api: "project",
};

export const kindFitsScope = (kind: DataSourceKind, scope: DataSourceScope): boolean =>
  (KIND_SCOPE[kind] === "project") === (scope === PROJECT_SCOPE);

export const kindsForScope = (scope: DataSourceScope): DataSourceKind[] =>
  DATA_SOURCE_KINDS.filter((kind) => kindFitsScope(kind, scope));

const hostSchema = z
  .string()
  .trim()
  .min(1, "Enter the host or IP")
  .max(253)
  .regex(/^[A-Za-z0-9.-]+$/, "Host name or IP address only");

/**
 * PII masking for database results (PLAN §10): listed field names / JSON paths are replaced, and built-in detectors
 * (emails, phone numbers, card numbers, JWTs, API keys) run on every value. Always on in production.
 */
export const piiSettingsSchema = z.strictObject({
  maskPii: z.boolean().default(true),
  piiFields: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
});

/** Where an API takes its key: a header (`Authorization: Bearer …`) or a query parameter (`?access_token=…`). */
export const API_KEY_PLACES = ["header", "query"] as const;
export type ApiKeyPlace = (typeof API_KEY_PLACES)[number];

/** How a request carries the key. */
export const keyPlacementSchema = z.strictObject({
  in: z.enum(API_KEY_PLACES),
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, "A header or parameter name"),
  /** Header value before the key, e.g. "Bearer". */
  prefix: z
    .string()
    .max(20)
    .regex(/^[A-Za-z0-9_-]*$/, "One word, e.g. Bearer")
    .optional(),
});
export type KeyPlacement = z.infer<typeof keyPlacementSchema>;

/** What agents have learned about an API provider's docs (shared across projects), for the saved-notes view. */
export const savedApiDocsSchema = z.strictObject({
  provider: z.string(),
  notes: z.string(),
  keyAs: keyPlacementSchema.nullable(),
  baseUrl: z.string().nullable(),
  savedAt: z.string(),
});
export type SavedApiDocs = z.infer<typeof savedApiDocsSchema>;

/** Everything needed to call an API, except the key. */
export interface ApiEndpoint {
  readonly label: string;
  /** Requests go only under this URL (same origin, same path prefix). */
  readonly baseUrl: string;
  /** Known providers: from their docs. Others: null, and the agent says how per call, from the docs it finds. */
  readonly key: KeyPlacement | null;
  /** Where agents read how the API works; empty: they search for the provider's docs. */
  readonly docsUrl: string;
  /** A cheap read for Test connection, under the base URL. */
  readonly testPath: string;
}

/**
 * Providers you pick by name: address, key placement and docs come from the provider's documentation, so you only
 * paste the key.
 */
export const API_PROVIDERS = {
  // developers.facebook.com/docs/graph-api/overview: versioned paths (unversioned means the oldest version),
  // key as the access_token query parameter. v26.0 released 2026-07-29.
  meta: {
    label: "Meta Marketing API",
    baseUrl: "https://graph.facebook.com/v26.0",
    key: { in: "query", name: "access_token" },
    docsUrl: "https://developers.facebook.com/docs/marketing-api",
    testPath: "/me?fields=id,name",
  },
} as const satisfies Readonly<Record<string, ApiEndpoint>>;

/** The known provider you named (by its name, any case), or null for one Tracewise doesn't know. */
export const knownProvider = (name: string): ApiEndpoint | null =>
  Object.values(API_PROVIDERS).find((p) => p.label.toLowerCase() === name.trim().toLowerCase()) ?? null;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https only: the key travels with every request. Plain http is allowed on this machine (local services, tests). */
export const isSafeApiUrl = (raw: string): boolean => {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
  );
};

/**
 * Just the provider's name. A known provider brings its address and docs; for any other, an agent finds them in
 * its docs and you confirm the address in chat before the key goes there. Personal data in answers is always
 * masked.
 */
const apiSettingsSchema = piiSettingsSchema.extend({
  provider: z.string().trim().min(1, "Enter the provider").max(60),
});
export type ApiSettings = z.infer<typeof apiSettingsSchema>;

/** The provider's name as shown: a known provider's own spelling, else yours. */
export const providerLabel = (settings: ApiSettings): string =>
  knownProvider(settings.provider)?.label ?? settings.provider.trim();

/** Non-secret settings per kind (discriminated by `kind`). */
export const dataSourceConfigSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("postgres"), settings: piiSettingsSchema }),
  z.strictObject({
    kind: z.literal("mongodb"),
    settings: piiSettingsSchema.extend({
      database: z.string().trim().min(1, "Enter the database name").max(64),
    }),
  }),
  z.strictObject({ kind: z.literal("redis"), settings: piiSettingsSchema }),
  z.strictObject({
    kind: z.literal("coroot"),
    settings: piiSettingsSchema.extend({
      url: z.url("Enter Coroot's address, e.g. https://coroot.example.com"),
      project: z.string().trim().min(1, "Enter the Coroot project name or id").max(100),
    }),
  }),
  z.strictObject({
    kind: z.literal("server"),
    settings: piiSettingsSchema.extend({
      host: hostSchema,
      port: z.number().int().min(1).max(65_535),
      username: z
        .string()
        .trim()
        .min(1, "Enter the SSH user")
        .max(32)
        .regex(/^[a-z_][a-z0-9_-]*$/, "A Linux user name"),
      /** A saved SSH key (Settings → SSH keys) instead of a key or password stored for this server only. */
      sshKeyId: z.string().min(1).max(64).nullable().default(null),
    }),
  }),
  z.strictObject({
    kind: z.literal("kubernetes"),
    settings: piiSettingsSchema.extend({
      /** The kubeconfig context to use; empty: the kubeconfig's current context. */
      context: z.string().trim().max(253).default(""),
      namespace: z
        .string()
        .trim()
        .min(1, "Enter the namespace")
        .max(63)
        .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "A Kubernetes namespace name")
        .default("default"),
    }),
  }),
  z.strictObject({ kind: z.literal("api"), settings: apiSettingsSchema }),
]);

export type DataSourceConfig = z.infer<typeof dataSourceConfigSchema>;

/**
 * One log stream on a server: a Docker container, a PM2 app (its default log files), a systemd unit (journald), or a
 * log file. Agents may read any of them (your call, 2026-10-18); a file must be a log, never any file. Refs are
 * restricted to plain
 * names/paths here and are also shell-quoted when commands are built.
 */
export const LOG_TARGET_TYPES = ["docker", "pm2", "journal", "file"] as const;
export type LogTargetType = (typeof LOG_TARGET_TYPES)[number];

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const LOG_TARGET_REFS: Readonly<
  Record<LogTargetType, { readonly pattern: RegExp; readonly hint: string }>
> = {
  docker: { pattern: NAME, hint: "a container name" },
  pm2: { pattern: NAME, hint: "a PM2 app name" },
  journal: {
    pattern: /^[A-Za-z0-9][A-Za-z0-9@_.:-]{0,250}\.service$/,
    hint: "a systemd unit like nginx.service",
  },
  // A log file, not any file: under /var/log, or named *.log (e.g. /srv/shop/logs/api.log).
  file: {
    pattern: /^(?=\/var\/log\/|.*\.log$)\/(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._@+/-]{1,1023}$/,
    hint: "a log file under /var/log, or any *.log path",
  },
};

export const LOG_TARGET_LABELS: Readonly<Record<LogTargetType, string>> = {
  docker: "Docker",
  pm2: "PM2",
  journal: "systemd",
  file: "File",
};

/** Files that hold secrets, never logs: refused even when you add them yourself. */
const SECRET_FILE =
  /^\/etc\/g?shadow$|\/\.ssh\/|(?:^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx|kdbx)$|\/\.(?:aws|docker|kube|gnupg)\//;

export const logTargetSchema = z
  .strictObject({ type: z.enum(LOG_TARGET_TYPES), ref: z.string().trim().min(1).max(1024) })
  .refine((t) => LOG_TARGET_REFS[t.type].pattern.test(t.ref), {
    message: "Not a valid log target",
    path: ["ref"],
  })
  .refine((t) => t.type !== "file" || !SECRET_FILE.test(t.ref), {
    message: "That file holds secrets, not logs",
    path: ["ref"],
  });
export type LogTarget = z.infer<typeof logTargetSchema>;

/** How agents name a target: `docker:api`, `pm2:worker`, `journal:nginx.service`, `file:/var/log/app.log`. */
export const logTargetId = (target: LogTarget): string => `${target.type}:${target.ref}`;

/** An agent's target name (`docker:api`) as a checked target; null when it isn't one. */
export const parseLogTargetId = (id: string): LogTarget | null => {
  const colon = id.indexOf(":");
  if (colon < 1) return null;
  const parsed = logTargetSchema.safeParse({ type: id.slice(0, colon), ref: id.slice(colon + 1) });
  return parsed.success ? parsed.data : null;
};

/** An SSH host key fingerprint as `ssh-keygen -l` prints it (SHA-256, base64 without padding). */
export const hostKeyFingerprintSchema = z
  .string()
  .regex(/^SHA256:[A-Za-z0-9+/]{43}$/, "Not an SSH fingerprint");
export const pinHostKeyRequestSchema = z.strictObject({ fingerprint: hostKeyFingerprintSchema });

export interface SecretFieldSpec {
  readonly field: string;
  readonly label: string;
  readonly placeholder: string;
  /**
   * Required fields must all be saved. When a kind has none, at least one of its other fields must be, except
   * `optional` ones, which never count on their own (a key's passphrase).
   */
  readonly required: boolean;
  readonly optional?: boolean;
  readonly multiline?: boolean;
}

/** Secret fields per kind (lookup map). Values go to the Keychain only. */
export const SECRET_FIELDS: Readonly<Record<DataSourceKind, readonly SecretFieldSpec[]>> = {
  postgres: [
    {
      field: "connectionString",
      label: "Connection string",
      placeholder: "postgres://user:password@host:5432/database",
      required: true,
    },
  ],
  mongodb: [
    {
      field: "connectionString",
      label: "Connection string",
      placeholder: "mongodb+srv://user:password@cluster.example.net",
      required: true,
    },
  ],
  redis: [{ field: "url", label: "Redis URL", placeholder: "redis://:password@host:6379/0", required: true }],
  // A service account's API key (Coroot 1.27+: Organization → Add user → Service account). Viewer role is enough.
  coroot: [
    { field: "apiKey", label: "Service account API key", placeholder: "Coroot API key", required: true },
  ],
  kubernetes: [
    {
      field: "kubeconfig",
      label: "Kubeconfig",
      placeholder: "apiVersion: v1\nkind: Config\n…",
      required: true,
      multiline: true,
    },
  ],
  api: [{ field: "apiKey", label: "API key or token", placeholder: "Key from the provider", required: true }],
  server: [
    {
      field: "privateKey",
      label: "Private key",
      placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----",
      required: false,
      multiline: true,
    },
    {
      field: "passphrase",
      label: "Key passphrase",
      placeholder: "Only if the key has one",
      required: false,
      optional: true,
    },
    { field: "password", label: "Password", placeholder: "••••••••", required: false },
  ],
};

/** Whether a source has the secrets it needs (servers: a key or a password). One rule for the API and connectors. */
export const hasRequiredSecrets = (kind: DataSourceKind, saved: (field: string) => boolean): boolean => {
  const fields = SECRET_FIELDS[kind];
  const required = fields.filter((f) => f.required);
  return required.length > 0
    ? required.every((f) => saved(f.field))
    : fields.some((f) => !f.optional && saved(f.field));
};

/** Defaults for a new source of each kind, so the form starts valid where it can. */
export const DEFAULT_SETTINGS: {
  readonly [K in DataSourceKind]: Extract<DataSourceConfig, { kind: K }>["settings"];
} = {
  postgres: { maskPii: true, piiFields: [] },
  mongodb: { database: "", maskPii: true, piiFields: [] },
  redis: { maskPii: true, piiFields: [] },
  coroot: { url: "", project: "", maskPii: true, piiFields: [] },
  server: { host: "", port: 22, username: "root", sshKeyId: null, maskPii: true, piiFields: [] },
  kubernetes: { context: "", namespace: "default", maskPii: true, piiFields: [] },
  api: { provider: "", maskPii: true, piiFields: [] },
};

export const DATA_SOURCE_LABELS: Readonly<Record<DataSourceKind, string>> = {
  postgres: "PostgreSQL",
  mongodb: "MongoDB",
  redis: "Redis",
  coroot: "Coroot",
  server: "Server (SSH logs)",
  kubernetes: "Kubernetes",
  api: "HTTP API",
};

/** Create / update body: a name plus the kind's settings. The id is generated from the name. */
export const saveDataSourceRequestSchema = z
  .object({
    name: z.string().trim().min(1, "Give it a name").max(60),
    /** What reaching it needs from your network, e.g. "Needs WireGuard". Empty: none. */
    networkHint: z.string().trim().max(120, "Keep it under 120 characters").optional(),
  })
  .and(dataSourceConfigSchema);

export const credentialStatusSchema = z.strictObject({
  saved: z.boolean(),
  updatedAt: z.string().nullable(),
});

export const dataSourceDtoSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    /** An environment, or "project" for every environment. */
    environment: z.enum(DATA_SOURCE_SCOPES),
    credentials: z.record(z.string(), credentialStatusSchema),
    /** Every required secret is saved (for servers: a key or a password). */
    ready: z.boolean(),
    /** Servers: the pinned SSH host key fingerprint (not secret), null until you trust it. */
    hostKey: z.string().nullable(),
    /** APIs: where the key goes (a known provider's, or one you confirmed in chat); null until then. */
    apiAddress: z.string().nullable().default(null),
    /** Your note on what reaching it needs (e.g. "Needs WireGuard"). */
    networkHint: z.string().nullable().default(null),
  })
  .and(dataSourceConfigSchema);

/** Result of "Test connection": what was reached, and warnings such as "this user can write". */
export const connectionTestResultSchema = z.strictObject({
  ok: z.boolean(),
  summary: z.string(),
  warnings: z.array(z.string()),
  /** Servers: a host key that isn't trusted yet (first connection) or that changed since it was pinned. */
  hostKey: z.strictObject({ fingerprint: hostKeyFingerprintSchema, changed: z.boolean() }).optional(),
});

export type ConnectionTestResultDto = z.infer<typeof connectionTestResultSchema>;

export const saveCredentialRequestSchema = z.strictObject({ value: z.string().min(1).max(20_000) });

export type SaveDataSourceRequest = z.infer<typeof saveDataSourceRequestSchema>;
export type DataSourceDto = z.infer<typeof dataSourceDtoSchema>;
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;
