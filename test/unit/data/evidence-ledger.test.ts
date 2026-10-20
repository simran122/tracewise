import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { DataSourceService } from "../../../src/server/data/data-source-service.js";
import { type DataTool, DataToolService, dataSourcesListTool } from "../../../src/server/data/data-tools.js";
import { EvidenceLedger, ledgerKey } from "../../../src/server/data/evidence-ledger.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import { SourceUnreachableError } from "../../../src/server/data/source-health.js";
import { DataSourceStore } from "../../../src/server/persistence/data-source-store.js";
import { Database } from "../../../src/server/persistence/database.js";
import { FixedClock, NO_API_ADDRESSES, NO_SSH_KEYS } from "../../support/fakes.js";

const SECRET = "postgres://app:very-secret-pw@db.internal:5432/shop";
const MINUTE = 60_000;

const sources = async (): Promise<DataSourceService> => {
  const service = new DataSourceService(
    new DataSourceStore(new Database(":memory:")),
    new MemorySecretStore(),
    { get: () => ({ environment: () => ({}) }) },
    new FixedClock(),
    NO_SSH_KEYS,
    NO_API_ADDRESSES,
  );
  const orders = service.create("shop", "staging", {
    name: "Orders DB",
    kind: "postgres",
    settings: { maskPii: true, piiFields: [] },
  });
  await service.saveCredential("shop", "staging", orders.id, "connectionString", SECRET);
  return service;
};

/** A data-source read that counts its runs and echoes a secret and an email (both must stay out of digests). */
const counted = () => {
  const calls: unknown[] = [];
  const tool: DataTool = {
    name: "pg_query",
    description: "test",
    evidence: true,
    sourceKind: "postgres",
    input: z.strictObject({ source: z.string(), sql: z.string(), limit: z.number().default(50) }),
    run: async (args, context) => {
      calls.push(args);
      const source = context.sources[0];
      const secret = source ? ((await context.secretsFor(source))["connectionString"] ?? "") : "";
      return `rows=3 via ${secret} owner buyer@example.com ${"y".repeat(500)}`;
    },
  };
  return { tool, calls };
};

const lead = { runId: "r1", projectId: "shop", environment: "staging", source: { phase: "triage" } } as const;
const api = {
  ...lead,
  source: { phase: "repoInvestigation", repoId: "shop-api" },
} as const;
const web = {
  ...lead,
  source: { phase: "repoInvestigation", repoId: "shop-web" },
} as const;

const setup = async (tools: (fake: DataTool) => DataTool[] = (fake) => [fake]) => {
  const clock = new FixedClock(new Date("2026-10-20T06:30:00.000Z"));
  const ledger = new EvidenceLedger(clock, 10 * MINUTE);
  const { tool, calls } = counted();
  const service = new DataToolService(
    tools(tool),
    await sources(),
    new FixApprovals(clock),
    { record: () => undefined },
    undefined,
    ledger,
  );
  return { service, ledger, calls, clock };
};

const query = { source: "orders-db", sql: "SELECT * FROM orders" };

describe("ledgerKey", () => {
  it("normalises key order, whitespace and empty values", () => {
    expect(ledgerKey("pg_query", { sql: " SELECT 1 ", source: "db", note: null })).toBe(
      ledgerKey("pg_query", { source: "db", sql: "SELECT 1" }),
    );
    expect(ledgerKey("pg_query", { source: "db", sql: "SELECT 1" })).not.toBe(
      ledgerKey("pg_query", { source: "db", sql: "SELECT 2" }),
    );
    expect(ledgerKey("pg_query", { a: 1 })).not.toBe(ledgerKey("mongo_find", { a: 1 }));
  });
});

describe("the evidence ledger in the data-tool layer", () => {
  it("answers an exact repeat with the earlier digest instead of querying again", async () => {
    const { service, calls } = await setup();
    const first = await service.call("pg_query", query, lead);
    expect(first.text).toContain("rows=3");
    // Same query with the default spelled out and keys reordered: the same check.
    const again = await service.call(
      "pg_query",
      { sql: "SELECT * FROM orders ", limit: 50, source: "orders-db" },
      lead,
    );
    expect(calls).toHaveLength(1);
    expect(again.isError).toBe(false);
    expect(again.text).toMatch(
      /^Already fetched at 06:30 UTC \(seq 1\) by the Lead: rows=3 .*\. Pass refresh:true if the data may have changed\.$/,
    );
  });

  it("re-runs with refresh:true and after the freshness window", async () => {
    const { service, calls, clock } = await setup();
    await service.call("pg_query", query, lead);
    await service.call("pg_query", { ...query, refresh: true }, lead);
    expect(calls).toHaveLength(2);
    // refresh is the ledger's argument, never the tool's.
    expect(calls[1]).toEqual({ ...query, limit: 50 });
    clock.advance(11 * MINUTE);
    await service.call("pg_query", query, lead);
    expect(calls).toHaveLength(3);
    expect((await service.call("pg_query", { ...query, refresh: "yes" }, lead)).isError).toBe(true);
  });

  it("keeps digests short, redacted and PII-masked", async () => {
    const { service, ledger } = await setup();
    await service.call("pg_query", query, lead);
    const [check] = ledger.curate("r1");
    expect(check?.result.length).toBeLessThanOrEqual(200);
    expect(check?.result).not.toContain("very-secret-pw");
    expect(check?.result).not.toContain("buyer@example.com");
    expect(check).toMatchObject({
      source: "orders-db",
      check: 'pg_query {"limit":50,"sql":"SELECT * FROM orders"}',
    });
  });

  it("records a source it couldn't reach by its error class", async () => {
    let runs = 0;
    const down: DataTool = {
      name: "server_logs",
      description: "test",
      evidence: true,
      input: z.strictObject({ source: z.string() }),
      run: () => {
        runs += 1;
        return Promise.reject(
          new SourceUnreachableError(
            { id: "parallel-dev", name: "Parallel Dev", kind: "server", networkHint: null },
            "ECONNREFUSED",
          ),
        );
      },
    };
    const { service } = await setup(() => [down]);
    expect((await service.call("server_logs", { source: "parallel-dev" }, api)).text).toContain(
      "SOURCE_UNREACHABLE (ECONNREFUSED)",
    );
    const again = await service.call("server_logs", { source: "parallel-dev" }, api);
    expect(runs).toBe(1);
    expect(again.text).toBe(
      "Already tried at 06:30 UTC (seq 1) by the shop-api agent: SOURCE_UNREACHABLE (ECONNREFUSED). Pass refresh:true if the data may have changed.",
    );
  });

  it("isolation: another specialist gets a check's digest only once it's curated into the brief; the Lead always", async () => {
    const { service, ledger, calls } = await setup();
    await service.call("pg_query", query, api);
    // shop-web's agent never saw shop-api's result: its repeat runs.
    await service.call("pg_query", query, web);
    expect(calls).toHaveLength(2);
    // The Lead (the hub) gets anyone's.
    expect((await service.call("pg_query", query, lead)).text).toMatch(
      /^Already fetched .* by the shop-web agent/,
    );
    // The agent that made it gets its own.
    expect((await service.call("pg_query", query, web)).text).toMatch(/^Already fetched/);
    // Curated into the brief ("Already checked"): every agent may get the digest.
    ledger.curate("r1");
    expect((await service.call("pg_query", query, api)).text).toMatch(/^Already fetched/);
    expect(calls).toHaveLength(2);
  });

  it("never caches tools that aren't data-source reads", async () => {
    const { service, calls } = await setup((fake) => [fake, dataSourcesListTool]);
    await service.call("data_sources_list", {}, lead);
    expect((await service.call("data_sources_list", {}, lead)).text).not.toContain("Already fetched");
    expect(calls).toHaveLength(0);
  });

  it("is cleared when the run ends", async () => {
    const { service, ledger, calls } = await setup();
    await service.call("pg_query", query, lead);
    expect(ledger.summary("r1")).toContain("seq 1 · 06:30 UTC · the Lead · orders-db · pg_query");
    ledger.forget("r1");
    expect(ledger.summary("r1")).toBe("");
    expect(ledger.curate("r1")).toEqual([]);
    await service.call("pg_query", query, lead);
    expect(calls).toHaveLength(2);
  });

  it("offers refresh on data-source reads and loads the core tools of the run's source kinds eagerly", async () => {
    const mongo: DataTool = {
      name: "mongo_find",
      description: "test",
      evidence: true,
      sourceKind: "mongodb",
      input: z.strictObject({ source: z.string() }),
      run: () => Promise.resolve("[]"),
    };
    const { service } = await setup((fake) => [dataSourcesListTool, fake, mongo]);
    const listed = service.describe({ projectId: "shop", environment: "staging" });
    const byName = new Map(listed.map((tool) => [tool.name, tool]));
    expect(byName.get("pg_query")?.inputSchema).toMatchObject({
      properties: { refresh: { type: "boolean" } },
    });
    expect(byName.get("data_sources_list")?.inputSchema).not.toHaveProperty("properties.refresh");
    // Staging has a Postgres source, no MongoDB.
    expect(byName.get("data_sources_list")?._meta).toEqual({ "anthropic/alwaysLoad": true });
    expect(byName.get("pg_query")?._meta).toEqual({ "anthropic/alwaysLoad": true });
    expect(byName.get("mongo_find")?._meta).toBeUndefined();
    // Without a session, nothing is marked.
    expect(service.describe().some((tool) => tool._meta)).toBe(false);
  });
});
