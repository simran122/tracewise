import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { ConnectionTester } from "../../../src/server/data/connection-tester.js";
import {
  type Connector,
  type SourceTester,
  connectorTools,
} from "../../../src/server/data/connectors/connector.js";
import { DataSourceService } from "../../../src/server/data/data-source-service.js";
import { DataToolService } from "../../../src/server/data/data-tools.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import { RunConnections } from "../../../src/server/data/run-connections.js";
import {
  ConnectTimeoutError,
  SourceHealthLog,
  unreachableCode,
  withDeadline,
} from "../../../src/server/data/source-health.js";
import { DataSourceStore } from "../../../src/server/persistence/data-source-store.js";
import { Database } from "../../../src/server/persistence/database.js";
import { FixedClock, NO_API_ADDRESSES, NO_SSH_KEYS } from "../../support/fakes.js";

const coded = (code: string): Error => Object.assign(new Error(`connect ${code} 10.8.0.1:22`), { code });

/** node-redis's own timeout error: a class without a code. */
class ConnectionTimeoutError extends Error {}

const HINT =
  "Couldn't reach Parallel Dev. This is often the user's own network (VPN or tunnel off), not the remote. " +
  "Don't diagnose the remote from this; record it as an evidence gap and tell the user.";

describe("unreachableCode: connect failures are classified by a lookup map", () => {
  it.each([
    ["ECONNREFUSED", coded("ECONNREFUSED")],
    ["ETIMEDOUT", coded("ETIMEDOUT")],
    ["EHOSTUNREACH", coded("EHOSTUNREACH")],
    ["ENETUNREACH", coded("ENETUNREACH")],
    ["ENOTFOUND", coded("ENOTFOUND")],
    [
      "SSH_HANDSHAKE_TIMEOUT",
      Object.assign(new Error("Timed out while waiting for handshake"), { level: "client-timeout" }),
    ],
    ["CONNECT_TIMEOUT", new ConnectTimeoutError(15_000)],
    ["CONNECT_TIMEOUT", new ConnectionTimeoutError("Connection timeout")],
    ["ECONNREFUSED", new Error("wrapped", { cause: coded("ECONNREFUSED") })],
    ["ETIMEDOUT", new AggregateError([coded("ETIMEDOUT")], "connect failed")],
  ])("%s", (code, error) => {
    expect(unreachableCode(error)).toBe(code);
  });

  it("leaves other failures (auth, queries) alone", () => {
    expect(unreachableCode(new Error("password authentication failed"))).toBeNull();
    expect(unreachableCode(Object.assign(new Error("denied"), { code: "28P01" }))).toBeNull();
    expect(unreachableCode("ECONNREFUSED")).toBeNull();
  });

  it("gives up waiting at the deadline with a typed timeout, and hands a late value over", async () => {
    let late: string | null = null;
    const slow = new Promise<string>((resolve) => {
      setTimeout(() => {
        resolve("connection");
      }, 30);
    });
    const keepLate = (value: string): void => {
      late = value;
    };
    await expect(withDeadline(slow, 5, keepLate)).rejects.toBeInstanceOf(ConnectTimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(late).toBe("connection");
  });
});

const service = async () => {
  const sources = new DataSourceService(
    new DataSourceStore(new Database(":memory:")),
    new MemorySecretStore(),
    { get: () => ({ environment: () => ({}) }) },
    new FixedClock(),
    NO_SSH_KEYS,
    NO_API_ADDRESSES,
  );
  const dev = sources.create("parallel", "dev", {
    name: "Parallel Dev",
    networkHint: "Needs WireGuard",
    kind: "redis",
    settings: { maskPii: true, piiFields: [] },
  });
  const cache = sources.create("parallel", "dev", {
    name: "Cache",
    kind: "redis",
    settings: { maskPii: true, piiFields: [] },
  });
  for (const id of [dev.id, cache.id])
    await sources.saveCredential("parallel", "dev", id, "url", `redis://user:pw-${id}@10.8.0.1:6379`);
  return sources;
};

/** A Redis stand-in: "parallel-dev" is behind a VPN that's off; "cache" answers. */
const fakeRedis: Connector<"redis", string> = {
  kind: "redis",
  open: (source) =>
    source.id === "parallel-dev"
      ? Promise.reject(coded("ECONNREFUSED"))
      : Promise.resolve({ handle: "ok", close: () => Promise.resolve() }),
  test: () => Promise.resolve({ ok: true, summary: "Redis 7", warnings: [] }),
  tools: [
    {
      name: "redis_info",
      description: "INFO",
      input: z.strictObject({}),
      run: (handle) => Promise.resolve(handle),
    },
  ],
};

describe("a data tool that can't reach its source", () => {
  it("answers SOURCE_UNREACHABLE with the fixed hint and the code, and records it in the run's source health", async () => {
    const log = new SourceHealthLog();
    const tools = new DataToolService(
      connectorTools(fakeRedis, new RunConnections(new FixedClock())),
      await service(),
      new FixApprovals(new FixedClock()),
      { record: () => undefined },
      log,
    );
    const scope = { runId: "r1", projectId: "parallel", environment: "dev" } as const;
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await tools.call("redis_info", { source: "parallel-dev" }, scope);
      expect(result).toEqual({
        isError: true,
        text: `SOURCE_UNREACHABLE (ECONNREFUSED): ${HINT} The user's note on this source: Needs WireGuard`,
      });
    }
    expect((await tools.call("redis_info", { source: "cache" }, scope)).isError).toBe(false);
    // Three failures are one entry (run 97dbc07c stored ECONNREFUSED three times).
    expect(log.entries("r1")).toEqual([
      {
        sourceId: "parallel-dev",
        name: "Parallel Dev",
        kind: "redis",
        state: "unreachable",
        code: "ECONNREFUSED",
        detail: null,
        networkHint: "Needs WireGuard",
        seen: "midRun",
        skipped: false,
      },
    ]);
  });
});

describe("ConnectionTester.health (the run's pre-flight)", () => {
  it("tests every source in parallel within the timeout and classifies each one", async () => {
    const tester = (behaviour: (id: string) => Promise<void>): SourceTester => ({
      kind: "redis",
      test: async (source) => {
        await behaviour(source.id);
        return { ok: true, summary: "ok", warnings: [] };
      },
    });
    const sources = await service();
    const refused = new ConnectionTester(
      [tester((id) => (id === "parallel-dev" ? Promise.reject(coded("ECONNREFUSED")) : Promise.resolve()))],
      sources,
    );
    expect(await refused.health("parallel", "dev", 1000)).toEqual([
      expect.objectContaining({ sourceId: "cache", state: "reachable", code: null, seen: "preflight" }),
      expect.objectContaining({ sourceId: "parallel-dev", state: "unreachable", code: "ECONNREFUSED" }),
    ]);

    const hanging = new ConnectionTester([tester(() => new Promise(() => undefined))], sources);
    const started = Date.now();
    const timedOut = await hanging.health("parallel", "dev", 20);
    expect(Date.now() - started).toBeLessThan(500);
    expect(timedOut.map((entry) => entry.code)).toEqual(["CONNECT_TIMEOUT", "CONNECT_TIMEOUT"]);

    const auth = new ConnectionTester(
      [tester(() => Promise.reject(new Error("WRONGPASS for redis://user:pw-cache@10.8.0.1:6379")))],
      sources,
    );
    const [failed] = await auth.health("parallel", "dev", 1000);
    expect(failed).toMatchObject({ state: "failed", code: null });
    expect(failed?.detail).not.toContain("pw-cache");
  });
});
