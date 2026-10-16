import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../constants.js";

/**
 * Data sources an environment's agents may read: databases, Coroot, servers (logs over SSH).
 * Settings are plain config; secret fields are write-only (Keychain) and never returned by any API.
 */
export const DATA_SOURCE_KINDS = ["postgres", "mongodb", "redis", "coroot", "server"] as const;
export type DataSourceKind = (typeof DATA_SOURCE_KINDS)[number];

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
    settings: z.strictObject({
      host: hostSchema,
      port: z.number().int().min(1).max(65_535),
      username: z
        .string()
        .trim()
        .min(1, "Enter the SSH user")
        .max(32)
        .regex(/^[a-z_][a-z0-9_-]*$/, "A Linux user name"),
    }),
  }),
]);

export type DataSourceConfig = z.infer<typeof dataSourceConfigSchema>;

export interface SecretFieldSpec {
  readonly field: string;
  readonly label: string;
  readonly placeholder: string;
  /** At least one of the kind's `oneOf` fields must be saved before the source can be used. */
  readonly required: boolean;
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
  server: [
    {
      field: "privateKey",
      label: "Private key",
      placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----",
      required: false,
      multiline: true,
    },
    { field: "password", label: "Password", placeholder: "••••••••", required: false },
  ],
};

/** Defaults for a new source of each kind, so the form starts valid where it can. */
export const DEFAULT_SETTINGS: {
  readonly [K in DataSourceKind]: Extract<DataSourceConfig, { kind: K }>["settings"];
} = {
  postgres: { maskPii: true, piiFields: [] },
  mongodb: { database: "", maskPii: true, piiFields: [] },
  redis: { maskPii: true, piiFields: [] },
  coroot: { url: "", project: "", maskPii: true, piiFields: [] },
  server: { host: "", port: 22, username: "root" },
};

export const DATA_SOURCE_LABELS: Readonly<Record<DataSourceKind, string>> = {
  postgres: "PostgreSQL",
  mongodb: "MongoDB",
  redis: "Redis",
  coroot: "Coroot",
  server: "Server (SSH logs)",
};

/** Create / update body: a name plus the kind's settings. The id is generated from the name. */
export const saveDataSourceRequestSchema = z
  .object({ name: z.string().trim().min(1, "Give it a name").max(60) })
  .and(dataSourceConfigSchema);

export const credentialStatusSchema = z.strictObject({
  saved: z.boolean(),
  updatedAt: z.string().nullable(),
});

export const dataSourceDtoSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    environment: z.enum(ENVIRONMENT_KINDS),
    credentials: z.record(z.string(), credentialStatusSchema),
    /** Every required secret is saved (for servers: a key or a password). */
    ready: z.boolean(),
  })
  .and(dataSourceConfigSchema);

/** Result of "Test connection": what was reached, and warnings such as "this user can write". */
export const connectionTestResultSchema = z.strictObject({
  ok: z.boolean(),
  summary: z.string(),
  warnings: z.array(z.string()),
});

export type ConnectionTestResultDto = z.infer<typeof connectionTestResultSchema>;

export const saveCredentialRequestSchema = z.strictObject({ value: z.string().min(1).max(20_000) });

export type SaveDataSourceRequest = z.infer<typeof saveDataSourceRequestSchema>;
export type DataSourceDto = z.infer<typeof dataSourceDtoSchema>;
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;
