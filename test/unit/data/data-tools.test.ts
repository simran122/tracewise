import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { DataSourceService } from "../../../src/server/data/data-source-service.js";
import { type DataTool, DataToolService, dataSourcesListTool } from "../../../src/server/data/data-tools.js";
import { DataSourceStore } from "../../../src/server/persistence/data-source-store.js";
import { Database } from "../../../src/server/persistence/database.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import { FixedClock, NO_API_ADDRESSES, NO_SSH_KEYS } from "../../support/fakes.js";

const NO_AUDIT = { record: () => undefined };

const SECRET = "postgres://app:very-secret-pw@db.internal:5432/shop";

const setup = async () => {
  const projects = { get: () => ({ environment: () => ({}) }) };
  const service = new DataSourceService(
    new DataSourceStore(new Database(":memory:")),
    new MemorySecretStore(),
    projects,
    new FixedClock(),
    NO_SSH_KEYS,
    NO_API_ADDRESSES,
  );
  const orders = service.create("shop", "staging", {
    name: "Orders DB",
    kind: "postgres",
    settings: { maskPii: true, piiFields: [] },
  });
  service.create("shop", "production", {
    name: "Prod DB",
    kind: "postgres",
    settings: { maskPii: true, piiFields: [] },
  });
  await service.saveCredential("shop", "staging", orders.id, "connectionString", SECRET);
  return service;
};

/** A careless connector that echoes its connection string and fails with it too. */
const leakyTool: DataTool = {
  name: "leaky",
  description: "test",
  input: z.strictObject({ fail: z.boolean() }),
  run: async (args, context) => {
    const source = context.sources[0];
    const secrets = source ? await context.secretsFor(source) : {};
    const text = `connected to ${secrets["connectionString"] ?? "?"} as user:hunter2@host`;
    if ((args as { fail: boolean }).fail) throw new Error(text);
    return `${text}\n${"x".repeat(30_000)}`;
  },
};

const scope = { runId: "r1", projectId: "shop", environment: "staging" } as const;

describe("DataToolService", () => {
  it("lists only the run's environment's sources, by name", async () => {
    const tools = new DataToolService(
      [dataSourcesListTool],
      await setup(),
      new FixApprovals(new FixedClock()),
      NO_AUDIT,
    );
    const result = await tools.call("data_sources_list", {}, scope);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual([{ name: "orders-db", kind: "PostgreSQL", label: "Orders DB" }]);
    expect(tools.describe()[0]).toMatchObject({ name: "data_sources_list", inputSchema: { type: "object" } });
  });

  it("scrubs secrets from results and errors, caps size, and validates input", async () => {
    const tools = new DataToolService(
      [leakyTool],
      await setup(),
      new FixApprovals(new FixedClock()),
      NO_AUDIT,
    );
    const ok = await tools.call("leaky", { fail: false }, scope);
    expect(ok.text).not.toContain("very-secret-pw");
    expect(ok.text).not.toContain("hunter2");
    expect(ok.text).toContain("(truncated)");
    expect(ok.text.length).toBeLessThan(20_100);

    const failed = await tools.call("leaky", { fail: true }, scope);
    expect(failed.isError).toBe(true);
    expect(failed.text).not.toContain("very-secret-pw");

    expect((await tools.call("leaky", { fail: "yes" }, scope)).isError).toBe(true);
    expect((await tools.call("nope", {}, scope)).text).toContain("Unknown data tool");
  });
});
