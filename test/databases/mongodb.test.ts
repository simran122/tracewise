import { MongoClient, ObjectId } from "mongodb";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mongodbConnector } from "../../src/server/data/connectors/mongodb.js";
import { harness } from "./harness.js";

const PASSWORD = "Mongo-Secret-PW";
const KNOWN_ID = new ObjectId();
let container: StartedTestContainer;
let url: string;

const countUsers = async (): Promise<number> => {
  const client = await MongoClient.connect(url);
  const n = await client.db("shop").collection("users").countDocuments();
  await client.close();
  return n;
};

beforeAll(async () => {
  container = await new GenericContainer("mongo:7")
    .withEnvironment({ MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: PASSWORD })
    .withExposedPorts(27017)
    // The image starts mongod once to create the root user, then restarts it: wait for the second start.
    .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/, 2))
    .start();
  // root on purpose: the app's own walls must hold even when the database would allow writes.
  url = `mongodb://root:${PASSWORD}@${container.getHost()}:${container.getMappedPort(27017)}/?authSource=admin`;
  const client = await MongoClient.connect(url);
  const users = client.db("shop").collection("users");
  await users.insertMany([
    {
      _id: KNOWN_ID,
      email: "first@example.com",
      plan: "pro",
      address: { city: "Pune", zip: "411001" },
      signedUpAt: new Date("2026-01-02"),
    },
    ...Array.from({ length: 40 }, (_, n) => ({
      email: `user${n}@example.com`,
      plan: n % 2 ? "free" : "pro",
      address: { city: "Delhi" },
    })),
  ]);
  await users.createIndex({ email: 1 });
  await client.close();
});

afterAll(async () => {
  await container.stop();
});

const source = (environment: "staging" | "production") => ({
  environment,
  body: {
    name: "Users",
    kind: "mongodb" as const,
    settings: { database: "shop", maskPii: true, piiFields: ["address"] },
  },
  secrets: { connectionString: url },
});

describe("MongoDB connector (real database)", () => {
  it("finds with Extended JSON filters, masks PII and listed paths, caps results", async () => {
    const { call, connections } = await harness(mongodbConnector, [source("staging")]);
    expect((await call("staging", "mongo_list_collections", { source: "users" })).text).toContain("users");

    const one = JSON.parse(
      (
        await call("staging", "mongo_find", {
          source: "users",
          collection: "users",
          filter: { _id: { $oid: KNOWN_ID.toHexString() } },
        })
      ).text,
    ) as { documents: Record<string, unknown>[] };
    expect(one.documents[0]).toMatchObject({ email: "[pii]", plan: "pro", address: "[pii]" });

    const many = JSON.parse(
      (
        await call("staging", "mongo_find", {
          source: "users",
          collection: "users",
          filter: { plan: "free" },
          sort: { email: 1 },
          limit: 5,
        })
      ).text,
    ) as { documents: unknown[]; truncated: boolean };
    expect(many.documents).toHaveLength(5);
    expect(many.truncated).toBe(true);

    const grouped = await call("staging", "mongo_aggregate", {
      source: "users",
      collection: "users",
      pipeline: [{ $group: { _id: "$plan", n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
    });
    expect(grouped.text).toContain('"n": 20');
    expect(
      (
        await call("staging", "mongo_count", {
          source: "users",
          collection: "users",
          filter: { plan: "pro" },
        })
      ).text,
    ).toContain('"count": 21');
    expect((await call("staging", "mongo_indexes", { source: "users", collection: "users" })).text).toContain(
      "email_1",
    );
    expect(
      (
        await call("staging", "mongo_explain", {
          source: "users",
          collection: "users",
          filter: { email: "x" },
        })
      ).text,
    ).toContain("IXSCAN");
    expect(
      (await call("staging", "mongo_sample_schema", { source: "users", collection: "users" })).text,
    ).toContain('"email"');
    await connections.closeAll();
  });

  it("refuses write stages and server-side JavaScript; the data is unchanged", async () => {
    const { call, connections } = await harness(mongodbConnector, [source("staging")]);
    const before = await countUsers();
    const attempts: [string, Record<string, unknown>][] = [
      ["mongo_aggregate", { pipeline: [{ $match: {} }, { $out: "stolen" }] }],
      ["mongo_aggregate", { pipeline: [{ $merge: { into: "users" } }] }],
      ["mongo_find", { filter: { $where: "this.plan == 'pro'" } }],
      [
        "mongo_find",
        { filter: { $expr: { $function: { body: "function() { return true }", args: [], lang: "js" } } } },
      ],
      ["mongo_aggregate", { pipeline: [{ $group: { _id: null, x: { $accumulator: {} } } }] }],
    ];
    for (const [tool, args] of attempts) {
      const refused = await call("staging", tool, { source: "users", collection: "users", ...args });
      expect(refused.isError, JSON.stringify(args)).toBe(true);
      expect(refused.text).toMatch(/Not allowed/);
    }
    expect(await countUsers()).toBe(before);
    const client = await MongoClient.connect(url);
    expect(await client.db("shop").listCollections({ name: "stolen" }).toArray()).toEqual([]);
    await client.close();
    await connections.closeAll();
  });

  it("tests the connection and warns that root can write; wrong passwords never leak", async () => {
    const { call, connections } = await harness(mongodbConnector, [
      {
        environment: "staging",
        body: {
          name: "Wrong",
          kind: "mongodb",
          settings: { database: "shop", maskPii: true, piiFields: [] },
        },
        secrets: { connectionString: url.replace(PASSWORD, "Not-Right-PW") },
      },
    ]);
    const opened = await mongodbConnector.open(
      {
        projectId: "shop",
        environment: "staging",
        id: "x",
        name: "x",
        config: source("staging").body,
        hostKey: null,
        networkHint: null,
      },
      { connectionString: url },
      { environment: "staging" },
    );
    const result = await mongodbConnector.test(opened.handle, { environment: "staging" });
    expect(result.summary).toMatch(/MongoDB 7\..* · database shop · user root/);
    expect(result.warnings[0]).toMatch(/can write/);
    await opened.close();

    const wrong = await call("staging", "mongo_list_collections", { source: "wrong" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).not.toContain("Not-Right-PW");
    await connections.closeAll();
  });
});
