import { describe, expect, it, vi } from "vitest";

/** Every client the connector creates: the database it selected and the commands it sent. */
const clients: { selected: number | null; sent: string[][]; closed: boolean }[] = [];

vi.mock("redis", () => ({
  createClient: () => {
    const client = { selected: null as number | null, sent: [] as string[][], closed: false };
    clients.push(client);
    return {
      on: () => undefined,
      connect: () => Promise.resolve(),
      SELECT: (db: number) => {
        client.selected = db;
        return Promise.resolve();
      },
      sendCommand: (args: string[]) => {
        client.sent.push(args);
        return Promise.resolve(args[0] === "INFO" ? `# ${args[1] ?? ""}\r\nerrorstat_ERR:count=3` : "v");
      },
      close: () => {
        client.closed = true;
        return Promise.resolve();
      },
    };
  },
}));

const { redisConnector, redisDefaultDb } = await import("../../../src/server/data/connectors/redis.js");

const source = {
  id: "cache",
  projectId: "parallel",
  environment: "dev" as const,
  name: "Cache",
  networkHint: null,
  config: { kind: "redis" as const, settings: { maskPii: false, piiFields: [] } },
};

const tool = (name: string) => {
  const spec = redisConnector.tools.find((t) => t.name === name);
  if (!spec) throw new Error(name);
  return spec;
};

describe("Redis connector: databases and errorstats (run 97dbc07c: the app lived in db1, the tools read db0)", () => {
  it("reads the URL's database by default and another one with db", async () => {
    clients.length = 0;
    expect(redisDefaultDb("redis://:pw@host:6379/1")).toBe(1);
    expect(redisDefaultDb("redis://host:6379")).toBe(0);
    expect(redisDefaultDb("not a url")).toBe(0);

    const opened = await redisConnector.open(
      source as never,
      { url: "redis://:pw@10.0.0.5:6379/0" },
      { environment: "dev" },
    );
    const get = tool("redis_get");
    await get.run(opened.handle, { key: "rl:dsp:tiktok" }, { environment: "dev" });
    await get.run(opened.handle, { key: "rl:dsp:tiktok", db: 1 }, { environment: "dev" });
    await get.run(opened.handle, { key: "other", db: 1 }, { environment: "dev" });
    // One connection for the URL's db0, one more for db1 (selected once, reused).
    expect(clients.map((c) => c.selected)).toEqual([null, 1]);
    expect(clients[0]?.sent).toEqual([["GET", "rl:dsp:tiktok"]]);
    expect(clients[1]?.sent).toEqual([
      ["GET", "rl:dsp:tiktok"],
      ["GET", "other"],
    ]);
    await opened.close();
    expect(clients.every((c) => c.closed)).toBe(true);
  });

  it("offers db on every tool and an errorstats section in redis_info", async () => {
    clients.length = 0;
    for (const spec of redisConnector.tools) expect(Object.keys(spec.input.shape)).toContain("db");
    expect(tool("redis_get").input.safeParse({ key: "k", db: 16 }).success).toBe(false);
    const opened = await redisConnector.open(
      source as never,
      { url: "redis://h:6379/2" },
      { environment: "dev" },
    );
    const info = await tool("redis_info").run(
      opened.handle,
      { section: "errorstats" },
      { environment: "dev" },
    );
    expect(info).toContain("errorstat_ERR:count=3");
    expect(clients[0]?.sent).toEqual([["INFO", "errorstats"]]);
  });
});
