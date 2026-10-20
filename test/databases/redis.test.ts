import { createClient } from "redis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redisConnector } from "../../src/server/data/connectors/redis.js";
import { harness } from "./harness.js";

const PASSWORD = "Redis-Secret-PW";
let container: StartedTestContainer;
let url: string;

beforeAll(async () => {
  container = await new GenericContainer("redis:7-alpine")
    .withCommand(["redis-server", "--requirepass", PASSWORD])
    .withExposedPorts(6379)
    .start();
  url = `redis://:${PASSWORD}@${container.getHost()}:${container.getMappedPort(6379)}/0`;
  const client = createClient({ url });
  await client.connect();
  await client.set("session:42", JSON.stringify({ email: "buyer@example.com", cart: 3 }));
  await client.expire("session:42", 3600);
  for (let n = 0; n < 1500; n++) await client.hSet("big:hash", `field${n}`, `value${n}`);
  await client.rPush("queue:jobs", ["a", "b", "c"]);
  await client.sAdd("tags", ["red", "green"]);
  await client.zAdd("leaderboard", [
    { score: 10, value: "ann" },
    { score: 20, value: "bob" },
  ]);
  await client.close();
});

afterAll(async () => {
  await container.stop();
});

const source = {
  environment: "staging" as const,
  body: { name: "Cache", kind: "redis" as const, settings: { maskPii: true, piiFields: [] } },
  secrets: { url: "" },
};

describe("Redis connector (real server)", () => {
  it("reads every type with caps, masks PII, and exposes no write command", async () => {
    const { call, connections, tools } = await harness(redisConnector, [{ ...source, secrets: { url } }]);
    expect(
      tools
        .describe()
        .map((t) => t.name)
        .sort(),
    ).toEqual([
      "redis_get",
      "redis_hgetall",
      "redis_info",
      "redis_lrange",
      "redis_memory_usage",
      "redis_scan",
      "redis_smembers",
      "redis_ttl",
      "redis_type",
      "redis_zrange",
    ]);

    expect((await call("staging", "redis_scan", { source: "cache", pattern: "session:*" })).text).toContain(
      "session:42",
    );
    const session = await call("staging", "redis_get", { source: "cache", key: "session:42" });
    expect(session.text).toContain("[pii]");
    expect(session.text).not.toContain("buyer@example.com");
    expect((await call("staging", "redis_ttl", { source: "cache", key: "session:42" })).text).toMatch(
      /"ttl": \d+/,
    );
    expect((await call("staging", "redis_type", { source: "cache", key: "big:hash" })).text).toContain(
      "hash",
    );

    const hash = JSON.parse(
      (await call("staging", "redis_hgetall", { source: "cache", key: "big:hash" })).text,
    ) as {
      size: number;
      fields: Record<string, string>;
      truncated: boolean;
    };
    expect(hash.size).toBe(1500);
    expect(Object.keys(hash.fields).length).toBeLessThanOrEqual(100);
    expect(hash.truncated).toBe(true);

    expect((await call("staging", "redis_lrange", { source: "cache", key: "queue:jobs" })).text).toContain(
      '"c"',
    );
    expect((await call("staging", "redis_smembers", { source: "cache", key: "tags" })).text).toContain(
      "green",
    );
    expect((await call("staging", "redis_zrange", { source: "cache", key: "leaderboard" })).text).toContain(
      '"score": 20',
    );
    expect((await call("staging", "redis_info", { source: "cache", section: "memory" })).text).toContain(
      "used_memory",
    );
    expect((await call("staging", "redis_memory_usage", { source: "cache", key: "tags" })).text).toMatch(
      /"bytes": \d+/,
    );
    await connections.closeAll();
  });

  it("tests the connection and warns that the default user can write; wrong passwords never leak", async () => {
    const { call, connections } = await harness(redisConnector, [
      { ...source, secrets: { url: url.replace(PASSWORD, "Wrong-PW-123") } },
    ]);
    const opened = await redisConnector.open(
      {
        projectId: "shop",
        environment: "staging",
        id: "x",
        name: "x",
        config: source.body,
        hostKey: null,
        networkHint: null,
      },
      { url },
      { environment: "staging" },
    );
    const result = await redisConnector.test(opened.handle, { environment: "staging" });
    expect(result.summary).toMatch(/Redis 7\..* · user default/);
    expect(result.warnings[0]).toMatch(/can write/);
    await opened.close();

    const wrong = await call("staging", "redis_get", { source: "cache", key: "x" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).not.toContain("Wrong-PW-123");
    await connections.closeAll();
  });
});
