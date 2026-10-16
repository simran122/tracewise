import type { Db, Document, MongoClient } from "mongodb";
import { z } from "zod";
import type { OpenConnection } from "../run-connections.js";
import { sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector, SourceToolSpec } from "./connector.js";
import { checkMongo } from "./mongo-guard.js";

const MAX_TIME_MS = 15_000;
const DEFAULT_DOCS = 20;
const MAX_DOCS = 100;

interface MongoHandle {
  readonly client: MongoClient;
  readonly db: Db;
  /** Extended JSON from the driver: `{ "$oid": … }`, `{ "$date": … }` in and out. */
  readonly ejson: {
    readonly parse: (value: unknown) => Document;
    readonly toJson: (value: unknown) => unknown;
  };
}

const doc = z.record(z.string(), z.unknown());
const collection = z.string().min(1).max(255).describe("Collection name");
const limit = z
  .number()
  .int()
  .min(1)
  .max(MAX_DOCS)
  .default(DEFAULT_DOCS)
  .describe(`Max documents (≤ ${MAX_DOCS})`);

/** Checks (first wall) and converts Extended JSON (ObjectIds, dates) for the driver. */
const input = (handle: MongoHandle, value: unknown, path: string): Document => {
  checkMongo(value, path);
  return handle.ejson.parse(value ?? {});
};

const typeName = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : value instanceof Date
        ? "date"
        : typeof value === "object"
          ? value.constructor.name === "Object"
            ? "object"
            : value.constructor.name
          : typeof value;

const TOOLS: readonly SourceToolSpec<MongoHandle>[] = [
  sourceTool<MongoHandle>({
    name: "mongo_list_collections",
    description: "Lists the collections in the source's database.",
    input: z.object({}),
    run: async (h) =>
      (await h.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort(),
  }),
  sourceTool<MongoHandle>({
    name: "mongo_find",
    description:
      "Finds documents. `filter`, `projection` and `sort` are MongoDB JSON (Extended JSON for ObjectIds/dates). " +
      "$where, $function and $accumulator are refused.",
    input: z.object({
      collection,
      filter: doc.default({}),
      projection: doc.optional(),
      sort: doc.optional(),
      limit,
    }),
    run: async (h, args) => {
      const max = Number(args["limit"]);
      const cursor = h.db
        .collection(String(args["collection"]))
        .find(input(h, args["filter"], "filter"), { maxTimeMS: MAX_TIME_MS })
        .limit(max + 1);
      if (args["projection"]) cursor.project(input(h, args["projection"], "projection"));
      if (args["sort"]) cursor.sort(input(h, args["sort"], "sort"));
      const docs = await cursor.toArray();
      return { documents: h.ejson.toJson(docs.slice(0, max)), truncated: docs.length > max };
    },
  }),
  sourceTool<MongoHandle>({
    name: "mongo_aggregate",
    description: "Runs a read-only aggregation pipeline (no $out / $merge / server-side JavaScript).",
    input: z.object({ collection, pipeline: z.array(doc).max(30), limit }),
    run: async (h, args) => {
      const max = Number(args["limit"]);
      const pipeline = (args["pipeline"] as unknown[]).map((stage, i) => input(h, stage, `pipeline[${i}]`));
      const docs = await h.db
        .collection(String(args["collection"]))
        .aggregate([...pipeline, { $limit: max + 1 }], { maxTimeMS: MAX_TIME_MS })
        .toArray();
      return { documents: h.ejson.toJson(docs.slice(0, max)), truncated: docs.length > max };
    },
  }),
  sourceTool<MongoHandle>({
    name: "mongo_count",
    description: "Counts documents matching a filter.",
    input: z.object({ collection, filter: doc.default({}) }),
    run: async (h, args) => ({
      count: await h.db
        .collection(String(args["collection"]))
        .countDocuments(input(h, args["filter"], "filter"), { maxTimeMS: MAX_TIME_MS }),
    }),
  }),
  sourceTool<MongoHandle>({
    name: "mongo_explain",
    description: "Shows the query plan (which index, how many documents examined) for a filter.",
    input: z.object({ collection, filter: doc.default({}) }),
    run: async (h, args) => {
      const plan = await h.db
        .collection(String(args["collection"]))
        .find(input(h, args["filter"], "filter"), { maxTimeMS: MAX_TIME_MS })
        .explain("executionStats");
      return h.ejson.toJson({
        queryPlanner: plan["queryPlanner"] as unknown,
        executionStats: plan["executionStats"] as unknown,
      });
    },
  }),
  sourceTool<MongoHandle>({
    name: "mongo_indexes",
    description: "Indexes of a collection.",
    input: z.object({ collection }),
    run: async (h, args) => h.ejson.toJson(await h.db.collection(String(args["collection"])).indexes()),
  }),
  sourceTool<MongoHandle>({
    name: "mongo_sample_schema",
    description: "Samples documents and reports each field's types and how often it appears.",
    input: z.object({ collection, size: z.number().int().min(1).max(50).default(20) }),
    run: async (h, args) => {
      const docs = await h.db
        .collection(String(args["collection"]))
        .aggregate([{ $sample: { size: Number(args["size"]) } }], { maxTimeMS: MAX_TIME_MS })
        .toArray();
      const fields = new Map<string, { types: Set<string>; present: number }>();
      for (const d of docs) {
        for (const [key, value] of Object.entries(d)) {
          const entry = fields.get(key) ?? { types: new Set<string>(), present: 0 };
          entry.types.add(typeName(value));
          entry.present += 1;
          fields.set(key, entry);
        }
      }
      return {
        sampled: docs.length,
        fields: Object.fromEntries(
          [...fields].map(([key, f]) => [key, { types: [...f.types], present: f.present }]),
        ),
      };
    },
  }),
];

/** Roles that can only read. Anything else (readWrite, dbOwner, root…) earns a warning outside local. */
const READ_ONLY_ROLES = new Set(["read", "readAnyDatabase", "clusterMonitor"]);

export const mongodbConnector: Connector<"mongodb", MongoHandle> = {
  kind: "mongodb",
  open: async (source, secrets, scope): Promise<OpenConnection<MongoHandle>> => {
    // Loaded on first use.
    const { MongoClient: Client, BSON } = await import("mongodb");
    const client = new Client(secrets["connectionString"] ?? "", {
      appName: "tracewise (read-only)",
      serverSelectionTimeoutMS: 10_000,
      maxPoolSize: 2,
      // Staging and production read from secondaries when there are any (PLAN §10).
      readPreference: scope.environment === "local" ? "primary" : "secondaryPreferred",
    });
    await client.connect();
    const ejson = {
      parse: (value: unknown): Document => {
        const parsed: unknown = BSON.EJSON.deserialize(value as Document, { relaxed: false });
        if (parsed === null || typeof parsed !== "object") throw new Error("Expected a JSON object.");
        return parsed;
      },
      toJson: (value: unknown): unknown => BSON.EJSON.serialize(value, { relaxed: true }),
    };
    return {
      handle: { client, db: client.db(source.config.settings.database), ejson },
      close: () => client.close(),
    };
  },
  test: async (h, scope): Promise<ConnectionTestResult> => {
    await h.db.command({ ping: 1 });
    const build = await h.db.admin().command({ buildInfo: 1 });
    const status = await h.db.admin().command({ connectionStatus: 1 });
    const auth = status["authInfo"] as
      { authenticatedUsers?: { user: string }[]; authenticatedUserRoles?: { role: string }[] } | undefined;
    const user = auth?.authenticatedUsers?.[0]?.user ?? "no authentication";
    const roles = auth?.authenticatedUserRoles?.map((r) => r.role) ?? [];
    const canWrite = roles.length === 0 || roles.some((role) => !READ_ONLY_ROLES.has(role));
    return {
      ok: true,
      summary: `MongoDB ${String(build["version"])} · database ${h.db.databaseName} · user ${user}`,
      warnings:
        canWrite && scope.environment !== "local"
          ? [
              "This user can write. Tracewise only reads, but a user with only the read role makes writes impossible even if every app check failed.",
            ]
          : [],
    };
  },
  tools: TOOLS,
};
