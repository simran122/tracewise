import type { Client as PgClient } from "pg";
import { z } from "zod";
import type { OpenConnection } from "../run-connections.js";
import { sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector, SourceToolSpec, ToolScope } from "./connector.js";
import { checkSelect } from "./sql-guard.js";

const STATEMENT_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_ROWS = 50;
const MAX_ROWS = 100;

/** Dates as ISO text, bytes as a size note; everything else is JSON-safe already (pg returns bigints as text). */
const jsonSafe = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
};

/**
 * Every statement runs as `BEGIN READ ONLY; SET LOCAL statement_timeout; …; ROLLBACK` (second wall after the SQL
 * guard). One client per run, so calls are serialized by pg's own query queue.
 */
const readOnly = async (
  client: PgClient,
  sql: string,
  params: readonly unknown[] = [],
): Promise<Record<string, unknown>[]> => {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const result = await client.query<Record<string, unknown>>(sql, [...params]);
    return result.rows.map((row) => jsonSafe(row) as Record<string, unknown>);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
};

const table = z.object({
  table: z.string().min(1).max(128).describe("Table name"),
  schema: z.string().min(1).max(128).default("public").describe("Schema (default public)"),
});

const limit = z
  .number()
  .int()
  .min(1)
  .max(MAX_ROWS)
  .default(DEFAULT_ROWS)
  .describe(`Max rows (≤ ${MAX_ROWS})`);

const TOOLS: readonly SourceToolSpec<PgClient>[] = [
  sourceTool<PgClient>({
    name: "pg_list_schemas",
    description: "Lists the schemas in a PostgreSQL source.",
    input: z.object({}),
    run: (client) =>
      readOnly(
        client,
        `SELECT schema_name FROM information_schema.schemata
         WHERE schema_name NOT IN ('pg_catalog', 'information_schema') AND schema_name NOT LIKE 'pg_toast%'
         ORDER BY schema_name`,
      ),
  }),
  sourceTool<PgClient>({
    name: "pg_list_tables",
    description: "Lists tables and views (up to 500), optionally in one schema.",
    input: z.object({ schema: z.string().min(1).max(128).optional() }),
    run: (client, args) =>
      readOnly(
        client,
        `SELECT table_schema, table_name, table_type FROM information_schema.tables
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND ($1::text IS NULL OR table_schema = $1)
         ORDER BY table_schema, table_name LIMIT 500`,
        [args["schema"] ?? null],
      ),
  }),
  sourceTool<PgClient>({
    name: "pg_describe_table",
    description: "Columns (name, type, nullable, default) and the estimated row count of a table.",
    input: table,
    run: async (client, args) => {
      const params = [args["schema"], args["table"]];
      const columns = await readOnly(
        client,
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        params,
      );
      if (columns.length === 0)
        throw new Error(`No table ${String(args["schema"])}.${String(args["table"])}.`);
      const [estimate] = await readOnly(
        client,
        `SELECT c.reltuples::bigint AS estimated_rows FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2`,
        params,
      );
      return { columns, estimatedRows: estimate?.["estimated_rows"] ?? null };
    },
  }),
  sourceTool<PgClient>({
    name: "pg_indexes",
    description: "Indexes of a table with their definitions.",
    input: table,
    run: (client, args) =>
      readOnly(
        client,
        "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname",
        [args["schema"], args["table"]],
      ),
  }),
  sourceTool<PgClient>({
    name: "pg_query",
    description:
      "Runs one read-only SELECT (or WITH … SELECT) and returns up to `limit` rows. Writes, DDL, row locks and " +
      "server-side functions are refused; the query also runs in a read-only transaction with a 15 s timeout.",
    input: z.object({ sql: z.string().min(1).max(10_000).describe("One SELECT statement"), limit }),
    run: async (client, args) => {
      const statement = checkSelect(String(args["sql"]));
      const max = Number(args["limit"]);
      const rows = await readOnly(client, `SELECT * FROM (${statement}) AS tracewise_query LIMIT ${max + 1}`);
      return { rows: rows.slice(0, max), truncated: rows.length > max };
    },
  }),
  sourceTool<PgClient>({
    name: "pg_explain",
    description:
      "Shows the query plan of one SELECT. `analyze: true` runs the query to time it (refused in production).",
    input: z.object({ sql: z.string().min(1).max(10_000), analyze: z.boolean().default(false) }),
    run: async (client, args, scope: ToolScope) => {
      const statement = checkSelect(String(args["sql"]));
      const analyze = args["analyze"] === true;
      if (analyze && scope.environment === "production") {
        throw new Error(
          "EXPLAIN ANALYZE runs the query; it is not allowed in production. Use analyze: false.",
        );
      }
      const rows = await readOnly(
        client,
        `EXPLAIN (FORMAT TEXT${analyze ? ", ANALYZE, BUFFERS" : ""}) ${statement}`,
      );
      return rows.map((row) => row["QUERY PLAN"]).join("\n");
    },
  }),
];

export const postgresConnector: Connector<"postgres", PgClient> = {
  kind: "postgres",
  open: async (_source, secrets): Promise<OpenConnection<PgClient>> => {
    // Loaded on first use, so projects without PostgreSQL never load the driver.
    const { default: pg } = await import("pg");
    const client = new pg.Client({
      connectionString: secrets["connectionString"],
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      application_name: "tracewise (read-only)",
    });
    client.on("error", () => undefined);
    await client.connect();
    return { handle: client, close: () => client.end() };
  },
  test: async (client, scope): Promise<ConnectionTestResult> => {
    const [info] = await readOnly(
      client,
      `SELECT current_user AS user, current_database() AS database, split_part(version(), ' ', 2) AS version,
              has_database_privilege(current_user, current_database(), 'CREATE') AS can_create,
              EXISTS (SELECT 1 FROM information_schema.table_privileges
                      WHERE grantee = current_user AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')) AS can_write`,
    );
    const canWrite = info?.["can_write"] === true || info?.["can_create"] === true;
    return {
      ok: true,
      summary: `PostgreSQL ${String(info?.["version"])} · database ${String(info?.["database"])} · user ${String(info?.["user"])}`,
      warnings:
        canWrite && scope.environment !== "local"
          ? [
              "This user can write. Tracewise only reads (read-only transactions), but a read-only database user makes writes impossible even if every app check failed.",
            ]
          : [],
    };
  },
  tools: TOOLS,
};
