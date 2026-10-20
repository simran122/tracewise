import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { postgresConnector } from "../../src/server/data/connectors/postgres.js";
import { harness } from "./harness.js";

const PASSWORD = "Sup3r-Secret-PW";
let container: StartedTestContainer;
let url: string;

const SEED = `
  CREATE TABLE orders (id serial PRIMARY KEY, email text, card text, total numeric, created_at timestamptz DEFAULT now());
  CREATE INDEX orders_email ON orders (email);
  INSERT INTO orders (email, card, total) SELECT 'buyer' || n || '@example.com', '4111 1111 1111 1111', n * 10 FROM generate_series(1, 150) n;
  CREATE FUNCTION sneaky() RETURNS int LANGUAGE sql AS $$ INSERT INTO orders (email, total) VALUES ('x@y.z', 0) RETURNING 1 $$;
`;

const countOrders = async (): Promise<number> => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const { rows } = await client.query<{ n: string }>("SELECT count(*) AS n FROM orders");
  await client.end();
  return Number(rows[0]?.n);
};

beforeAll(async () => {
  container = await new GenericContainer("postgres:16-alpine")
    .withEnvironment({ POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: "shop" })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  // A superuser on purpose: the app's own walls must hold even when the database would allow writes.
  url = `postgres://postgres:${PASSWORD}@${container.getHost()}:${container.getMappedPort(5432)}/shop`;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(SEED);
  await client.end();
});

afterAll(async () => {
  await container.stop();
});

const source = (environment: "staging" | "production", maskPii = true) => ({
  environment,
  body: { name: "Orders DB", kind: "postgres" as const, settings: { maskPii, piiFields: [] } },
  secrets: { connectionString: url },
});

describe("PostgreSQL connector (real database)", () => {
  it("reads, describes and explains; masks PII; caps rows", async () => {
    const { call, connections } = await harness(postgresConnector, [source("staging")]);
    const listed = await call("staging", "pg_list_tables", { source: "orders-db" });
    expect(listed.text).toContain('"table_name": "orders"');

    const described = JSON.parse(
      (await call("staging", "pg_describe_table", { source: "orders-db", table: "orders" })).text,
    ) as {
      columns: { column_name: string }[];
    };
    expect(described.columns.map((c) => c.column_name)).toEqual([
      "id",
      "email",
      "card",
      "total",
      "created_at",
    ]);
    expect((await call("staging", "pg_indexes", { source: "orders-db", table: "orders" })).text).toContain(
      "orders_email",
    );

    const queried = await call("staging", "pg_query", {
      source: "orders-db",
      sql: "SELECT id, email, card FROM orders ORDER BY id",
    });
    const result = JSON.parse(queried.text) as {
      rows: { email: string; card: string }[];
      truncated: boolean;
    };
    expect(result.rows).toHaveLength(50);
    expect(result.truncated).toBe(true);
    expect(result.rows[0]).toMatchObject({ email: "[pii]", card: "[pii]" });

    const plan = await call("staging", "pg_explain", {
      source: "orders-db",
      sql: "SELECT * FROM orders WHERE email = 'a'",
    });
    expect(plan.text).toMatch(/Scan/);
    await connections.closeAll();
  });

  it("refuses every write, even as a superuser and through a function", async () => {
    const { call, connections } = await harness(postgresConnector, [source("staging")]);
    const before = await countOrders();
    for (const sql of [
      "DELETE FROM orders",
      "SELECT 1; DELETE FROM orders",
      "WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d",
      "SELECT pg_terminate_backend(pg_backend_pid())",
    ]) {
      const refused = await call("staging", "pg_query", { source: "orders-db", sql });
      expect(refused.isError, sql).toBe(true);
    }
    // The guard doesn't know sneaky() writes; the read-only transaction does.
    const viaFunction = await call("staging", "pg_query", { source: "orders-db", sql: "SELECT sneaky()" });
    expect(viaFunction.isError).toBe(true);
    expect(viaFunction.text).toMatch(/read-only transaction/);
    expect(await countOrders()).toBe(before);
    await connections.closeAll();
  });

  it("refuses EXPLAIN ANALYZE in production and keeps PII masked there even if turned off", async () => {
    const { call, connections } = await harness(postgresConnector, [source("production", false)]);
    const analyze = await call("production", "pg_explain", {
      source: "orders-db",
      sql: "SELECT * FROM orders",
      analyze: true,
    });
    expect(analyze.text).toMatch(/not allowed in production/);
    const queried = await call("production", "pg_query", {
      source: "orders-db",
      sql: "SELECT email FROM orders LIMIT 1",
    });
    expect(queried.text).toContain("[pii]");
    await connections.closeAll();
  });

  it("reuses one connection per run and never leaks the password in errors", async () => {
    const { call, connections } = await harness(postgresConnector, [
      source("staging"),
      {
        environment: "staging",
        body: { name: "Wrong", kind: "postgres", settings: { maskPii: true, piiFields: [] } },
        secrets: { connectionString: url.replace(PASSWORD, "Not-The-Right-PW") },
      },
    ]);
    for (let i = 0; i < 3; i++) await call("staging", "pg_list_schemas", { source: "orders-db" });
    const sessions = JSON.parse(
      (
        await call("staging", "pg_query", {
          source: "orders-db",
          sql: "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'tracewise (read-only)'",
        })
      ).text,
    ) as { rows: { n: number }[] };
    expect(sessions.rows[0]?.n).toBe(1);

    const wrong = await call("staging", "pg_list_schemas", { source: "wrong" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).not.toContain("Not-The-Right-PW");
    expect(wrong.text).not.toContain(PASSWORD);
    await connections.closeAll();
  });

  it("tests the connection and warns when a non-local user can write", async () => {
    const { connections } = await harness(postgresConnector, []);
    const opened = await postgresConnector.open(
      {
        projectId: "shop",
        environment: "staging",
        id: "x",
        hostKey: null,
        networkHint: null,
        name: "x",
        config: { kind: "postgres", settings: { maskPii: true, piiFields: [] } },
      },
      { connectionString: url },
      { environment: "staging" },
    );
    const result = await postgresConnector.test(opened.handle, { environment: "staging" });
    expect(result.summary).toMatch(/PostgreSQL 16.* · database shop · user postgres/);
    expect(result.warnings[0]).toMatch(/can write/);
    await opened.close();
    await connections.closeAll();
  });
});
