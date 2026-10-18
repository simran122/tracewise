import {
  type DataSourceConfig,
  type DataSourceKind,
  knownProvider,
} from "../../../../shared/schemas/data-source.js";

export interface SettingFieldSpec {
  readonly key: string;
  readonly label: string;
  readonly placeholder: string;
  readonly numeric?: boolean;
}

/** Plain (non-secret) settings per kind, in form order (lookup map). */
export const SETTING_FIELDS: Readonly<Record<DataSourceKind, readonly SettingFieldSpec[]>> = {
  postgres: [],
  mongodb: [{ key: "database", label: "Database", placeholder: "shop" }],
  redis: [],
  coroot: [
    { key: "url", label: "Coroot URL", placeholder: "https://coroot.example.com" },
    { key: "project", label: "Coroot project", placeholder: "Project name or id" },
  ],
  server: [
    { key: "host", label: "Host or IP", placeholder: "10.0.0.5" },
    { key: "port", label: "SSH port", placeholder: "22", numeric: true },
    { key: "username", label: "SSH user", placeholder: "root" },
  ],
  kubernetes: [
    { key: "context", label: "Context", placeholder: "Current context in the kubeconfig" },
    { key: "namespace", label: "Default namespace", placeholder: "default" },
  ],
  api: [{ key: "provider", label: "Provider", placeholder: "e.g. Meta Marketing API" }],
};

/** One line under the name, so you can tell sources apart without opening them. Never shows secrets. */
const SUMMARIES: {
  readonly [K in DataSourceKind]: (settings: Extract<DataSourceConfig, { kind: K }>["settings"]) => string;
} = {
  postgres: () => "Connection string in the Keychain",
  mongodb: (s) => `Database ${s.database}`,
  redis: () => "URL in the Keychain",
  coroot: (s) => `${new URL(s.url).host} · ${s.project}`,
  server: (s) => `${s.username}@${s.host}:${s.port}`,
  kubernetes: (s) => `${s.context || "current context"} · ${s.namespace}`,
  api: (s) => {
    const known = knownProvider(s.provider);
    return known ? `${known.label} · ${new URL(known.baseUrl).host}` : s.provider;
  },
};

export const summary = (config: DataSourceConfig): string =>
  (SUMMARIES[config.kind] as (settings: DataSourceConfig["settings"]) => string)(config.settings);

/** Kinds whose results can contain personal data and get PII masking settings. */
export const PII_KINDS: ReadonlySet<DataSourceKind> = new Set([
  "postgres",
  "mongodb",
  "redis",
  "coroot",
  "server",
  "kubernetes",
]);
