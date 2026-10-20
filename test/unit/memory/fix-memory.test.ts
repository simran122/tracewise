import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { memorySearchTool } from "../../../src/server/data/data-tools.js";
import {
  FIX_MEMORY_TABLE_SQL,
  FORGET_INCONCLUSIVE_SQL,
  FixMemory,
  ftsQuery,
  indexExistingRuns,
} from "../../../src/server/memory/fix-memory.js";
import { Database } from "../../../src/server/persistence/database.js";
import type { RcaReport } from "../../../src/shared/schemas/rca.js";
import { type MemoryQuery, PAST_RUNS_NOTE, memoryQuerySchema } from "../../../src/shared/schemas/memory.js";
import { sampleRca } from "../../support/samples.js";

const timeoutRca = sampleRca({
  title: "Checkout times out under load: connection pool exhausted",
  summary: "Requests wait for a Postgres connection; the pool has 5 connections.",
  impact: { environment: "staging", affected: "Checkout during peak traffic", severity: "sev1" },
  timeline: [{ event: "Traffic doubles at 18:00 and checkout requests start waiting" }],
  evidence: [{ kind: "log", source: "api", reference: "api 18:02", excerpt: "TimeoutError: pool acquire" }],
  contributingFactors: ["Transactions held open across HTTP calls"],
  prevention: ["Alert on pool wait time"],
  rootCause: {
    kind: "found",
    location: "shop-api:src/db/pool.ts:12",
    mechanism: "Pool max 5 with long-held transactions",
  },
  fix: {
    status: "applied",
    changes: [
      { repoId: "shop-api", kind: "code", description: "Raise pool size and release connections early" },
    ],
    verification: ["Load test p99 < 300 ms"],
  },
});

/** Defaults as the API applies them: every project, newest first, page 1. */
const ALL: MemoryQuery = memoryQuerySchema.parse({});

const insertRun = (db: Database, id: string, project: string, rca: RcaReport | null, at: string): void => {
  db.run(
    `INSERT INTO runs (id, project_id, environment, mode, model, sandbox, trigger_kind, problem, status, rca_json,
       created_at, updated_at)
     VALUES (:id, :project, 'staging', 'investigate', 'opus', 0, 'manual', 'x', 'succeeded', :rca, :at, :at)`,
    { id, project, rca: rca ? JSON.stringify(rca) : null, at },
  );
};

const setup = () => {
  const db = new Database(":memory:");
  const memory = new FixMemory(db);
  insertRun(db, "run-cart", "shop", sampleRca(), "2026-10-10T10:00:00Z");
  insertRun(db, "run-pool", "shop", timeoutRca, "2026-10-12T10:00:00Z");
  insertRun(db, "run-other", "blog", timeoutRca, "2026-10-13T10:00:00Z");
  insertRun(db, "run-failed", "shop", null, "2026-10-14T10:00:00Z");
  for (const id of ["run-cart", "run-pool", "run-other", "run-failed"]) memory.indexRun(id);
  return { db, memory };
};

describe("FixMemory", () => {
  it("finds the most relevant past RCA in the same project, by words, stems and file names", () => {
    const { memory } = setup();
    const ids = (q: string): string[] => memory.search("shop", q, { limit: 5 }).map((f) => f.runId);
    expect(ids("checkout timeout pool")).toEqual(["run-pool"]);
    expect(ids("connections exhausted")[0]).toBe("run-pool"); // porter stemming: connections → connect
    expect(ids("quote.js")).toEqual(["run-cart"]); // file path from root cause / evidence
    expect(ids("qty contract")).toEqual(["run-cart"]);
    expect(memory.search("shop", "pool", { limit: 5, excludeRunId: "run-pool" })).toEqual([]);
    expect(memory.search("shop", "pool", { limit: 5 })[0]).toMatchObject({
      runId: "run-pool",
      environment: "staging",
      fixStatus: "applied",
      fixes: ["shop-api: Raise pool size and release connections early"],
    });
  });

  it("treats FTS syntax in input as plain words, and finds nothing without words", () => {
    const { memory } = setup();
    for (const q of [
      '"',
      "pool*",
      "NEAR(pool checkout)",
      "pool OR",
      "-pool",
      "pool AND NOT x",
      "^pool",
      ":",
    ]) {
      expect(() => memory.search("shop", q, { limit: 5 })).not.toThrow();
      expect(() => memory.browse({ ...ALL, q })).not.toThrow();
    }
    expect(memory.search("shop", "", { limit: 5 })).toEqual([]);
    expect(ftsQuery('NEAR("pool" checkout) OR *')).toBe('"near"* OR "pool"* OR "checkout"* OR "or"*');
  });

  it("browses with filters, every sort, pages and a total", () => {
    const { memory } = setup();
    const ids = (query: Partial<MemoryQuery>): string[] =>
      memory.browse({ ...ALL, ...query }).items.map((f) => f.runId);
    expect(ids({})).toEqual(["run-other", "run-pool", "run-cart"]); // newest first
    expect(ids({ projectId: "shop" })).toEqual(["run-pool", "run-cart"]);
    expect(ids({ severity: "sev1" })).toEqual(["run-other", "run-pool"]);
    expect(ids({ fixStatus: "proposed" })).toEqual(["run-cart"]);
    expect(ids({ environment: "production" })).toEqual([]);
    expect(ids({ sort: "date", dir: "asc" })).toEqual(["run-cart", "run-pool", "run-other"]);
    expect(ids({ sort: "severity", dir: "desc", projectId: "shop" })).toEqual(["run-pool", "run-cart"]); // sev1 first
    expect(ids({ sort: "severity", dir: "asc", projectId: "shop" })).toEqual(["run-cart", "run-pool"]);
    expect(ids({ sort: "title", dir: "asc", projectId: "shop" })).toEqual(["run-cart", "run-pool"]); // Cart < Checkout
    expect(ids({ q: "quote", sort: "relevance" })).toEqual(["run-cart"]);
    expect(ids({ sort: "relevance" })).toEqual(["run-other", "run-pool", "run-cart"]); // no words: by date

    const first = memory.browse({ ...ALL, pageSize: 10, page: 1 });
    expect(first).toMatchObject({ total: 3, page: 1, pageSize: 10 });
    const paged = (page: number) => memory.browse({ ...ALL, pageSize: 2, page });
    expect(paged(1).items.map((f) => f.runId)).toEqual(["run-other", "run-pool"]);
    expect(paged(2)).toMatchObject({ total: 3, items: [expect.objectContaining({ runId: "run-cart" })] });
    expect(paged(3).items).toEqual([]);
  });

  it("re-indexing a run replaces its entry", () => {
    const { db, memory } = setup();
    db.run("UPDATE runs SET rca_json = :rca WHERE id = 'run-cart'", {
      rca: JSON.stringify(sampleRca({ title: "Websocket reconnect storm" })),
    });
    memory.indexRun("run-cart");
    expect(memory.search("shop", "websocket", { limit: 5 }).map((f) => f.runId)).toEqual(["run-cart"]);
    // The old title's words are gone (only the title had "crashes"), and the run is indexed once.
    expect(memory.search("shop", "crashes", { limit: 5 })).toEqual([]);
    expect(memory.search("shop", "websocket qty", { limit: 5 }).map((f) => f.runId)).toEqual(["run-cart"]);
  });

  it("indexes RCAs saved before the index existed (migration backfill)", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("CREATE TABLE runs (id TEXT, project_id TEXT, rca_json TEXT)");
    raw
      .prepare("INSERT INTO runs VALUES ('old', 'shop', ?), ('none', 'shop', NULL)")
      .run(JSON.stringify(timeoutRca));
    raw.exec(FIX_MEMORY_TABLE_SQL);
    indexExistingRuns(raw);
    expect(raw.prepare("SELECT run_id FROM fix_memory WHERE fix_memory MATCH 'pool'").all()).toEqual([
      { run_id: "old" },
    ]);
  });

  it("memory_search answers for the run's own project only and never returns the run itself", async () => {
    const { memory } = setup();
    const tool = memorySearchTool(memory);
    const context = { runId: "run-pool", projectId: "shop", environment: "staging" as const, sources: [] };
    const run = (query: string) =>
      tool.run(tool.input.parse({ query }), { ...context, secretsFor: () => Promise.resolve({}) });
    expect(await run("pool exhausted")).toBe("No similar past RCAs in this project.");
    const [note, ...json] = (await run("quote quantity")).split("\n");
    // Framed as past runs that may not apply, each with its date and confidence.
    expect(note).toBe(PAST_RUNS_NOTE);
    expect(JSON.parse(json.join("\n"))).toEqual([
      expect.objectContaining({
        runId: "run-cart",
        date: "2026-10-10",
        confidence: sampleRca().confidence,
        rootCause: sampleRca().rootCause,
      }),
    ]);
  });

  it("never remembers an inconclusive RCA, so it can't anchor later runs", () => {
    const { db, memory } = setup();
    const blocked = sampleRca({
      title: "Inconclusive: checkout pool couldn't be read",
      rootCause: {
        kind: "inconclusive",
        location: "unknown",
        mechanism: "The checkout pool's database was unreachable",
        summary: "Couldn't conclude: the database was unreachable.",
      },
    });
    insertRun(db, "run-blocked", "shop", blocked, "2026-10-15T10:00:00Z");
    memory.indexRun("run-blocked");
    expect(
      memory.search("shop", "checkout pool unreachable", { limit: 5 }).map((f) => f.runId),
    ).not.toContain("run-blocked");
    // Migration 27: one indexed before the rule is dropped.
    db.run(
      `INSERT INTO fix_memory (run_id, project_id, title, symptoms, root_cause, files, fix)
       VALUES ('run-blocked', 'shop', 'Inconclusive checkout pool', '', '', '', '')`,
    );
    expect(memory.search("shop", "inconclusive", { limit: 5 }).map((f) => f.runId)).toEqual(["run-blocked"]);
    db.run(FORGET_INCONCLUSIVE_SQL);
    expect(memory.search("shop", "inconclusive", { limit: 5 })).toEqual([]);
    expect(memory.search("shop", "checkout timeout pool", { limit: 5 }).map((f) => f.runId)).toEqual([
      "run-pool",
    ]);
  });
});
