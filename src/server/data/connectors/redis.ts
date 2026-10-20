import { z } from "zod";
import type { OpenConnection } from "../run-connections.js";
import { sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector, SourceToolSpec } from "./connector.js";

/** The only commands Tracewise ever sends to Redis. No KEYS, MONITOR, EVAL, CONFIG, or anything that writes. */
const READ_COMMANDS = [
  "PING",
  "GET",
  "TYPE",
  "TTL",
  "SCAN",
  "HLEN",
  "HSCAN",
  "LRANGE",
  "SCARD",
  "SSCAN",
  "ZRANGE",
  "INFO",
  "MEMORY",
  "ACL",
] as const;
type ReadCommand = (typeof READ_COMMANDS)[number];

const MAX_VALUE_CHARS = 10_000;
const MAX_ITEMS = 100;
const MAX_SCAN_KEYS = 1000;

/** A connected client that can only send allowlisted commands. */
interface RedisReader {
  read(command: ReadCommand, ...args: string[]): Promise<unknown>;
}

/** The connection per database: the URL's own, and one more per other `db` an agent asks for. */
interface RedisDatabases {
  /** The reader for `db`, or the URL's database when it's undefined. */
  db(db: number | undefined): Promise<RedisReader>;
}

/** Redis's default config has 16 databases (0–15). */
const MAX_DB = 15;

/** The database a Redis URL selects (`redis://host:6379/1` → 1); none in the URL: 0. */
export const redisDefaultDb = (url: string): number => {
  const path = URL.canParse(url) ? new URL(url).pathname.replace(/^\//, "") : "";
  return /^\d+$/.test(path) ? Number(path) : 0;
};

const dbArg = z
  .number()
  .int()
  .min(0)
  .max(MAX_DB)
  .optional()
  .describe(
    "Database number (SELECT); default: the source's own (data_sources_list shows it). redis_info keyspace lists the databases with keys",
  );

const reply = z.union([z.string(), z.number(), z.null(), z.array(z.unknown())]);
const scanReply = z.tuple([z.string(), z.array(z.string())]);
const capText = (value: string | null): string | null =>
  value !== null && value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS)}…(truncated)` : value;

const key = z.string().min(1).max(1024).describe("Key name");

/** HSCAN / SSCAN until `max` items or the end, so a huge hash or set never comes back whole. */
const scanAll = async (
  r: RedisReader,
  command: "HSCAN" | "SSCAN",
  k: string,
  max: number,
): Promise<string[]> => {
  const items: string[] = [];
  let cursor = "0";
  do {
    const [next, batch] = scanReply.parse(await r.read(command, k, cursor, "COUNT", "100"));
    items.push(...batch);
    cursor = next;
  } while (cursor !== "0" && items.length < max);
  return items.slice(0, max);
};

const TOOLS: readonly SourceToolSpec<RedisReader>[] = [
  sourceTool<RedisReader>({
    name: "redis_get",
    description: "Value of a string key (capped at 10,000 characters).",
    input: z.object({ key }),
    run: async (r, a) => ({
      value: capText(
        z
          .string()
          .nullable()
          .parse(await r.read("GET", String(a["key"]))),
      ),
    }),
  }),
  sourceTool<RedisReader>({
    name: "redis_type",
    description: "Type of a key (string, hash, list, set, zset, stream, none).",
    input: z.object({ key }),
    run: async (r, a) => ({ type: reply.parse(await r.read("TYPE", String(a["key"]))) }),
  }),
  sourceTool<RedisReader>({
    name: "redis_ttl",
    description: "Seconds until a key expires (-1: no expiry, -2: missing).",
    input: z.object({ key }),
    run: async (r, a) => ({ ttl: reply.parse(await r.read("TTL", String(a["key"]))) }),
  }),
  sourceTool<RedisReader>({
    name: "redis_scan",
    description: "Finds keys matching a pattern with SCAN (never KEYS), up to `count` (≤ 1000).",
    input: z.object({
      pattern: z.string().min(1).max(256).default("*"),
      count: z.number().int().min(1).max(MAX_SCAN_KEYS).default(100),
    }),
    run: async (r, a) => {
      const max = Number(a["count"]);
      const keys: string[] = [];
      let cursor = "0";
      let rounds = 0;
      do {
        const [next, batch] = scanReply.parse(
          await r.read("SCAN", cursor, "MATCH", String(a["pattern"]), "COUNT", "200"),
        );
        keys.push(...batch);
        cursor = next;
        rounds += 1;
      } while (cursor !== "0" && keys.length < max && rounds < 500);
      return { keys: keys.slice(0, max), complete: cursor === "0" };
    },
  }),
  sourceTool<RedisReader>({
    name: "redis_hgetall",
    description: `Fields of a hash (up to ${MAX_ITEMS}).`,
    input: z.object({ key }),
    run: async (r, a) => {
      const k = String(a["key"]);
      const size = z.number().parse(await r.read("HLEN", k));
      const flat = await scanAll(r, "HSCAN", k, MAX_ITEMS * 2);
      const fields: Record<string, string | null> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i] ?? ""] = capText(flat[i + 1] ?? null);
      return { size, fields, truncated: size > Object.keys(fields).length };
    },
  }),
  sourceTool<RedisReader>({
    name: "redis_lrange",
    description: `Items of a list between start and stop (at most ${MAX_ITEMS}).`,
    input: z.object({
      key,
      start: z.number().int().default(0),
      stop: z
        .number()
        .int()
        .default(MAX_ITEMS - 1),
    }),
    run: async (r, a) => {
      const start = Number(a["start"]);
      const stop = Math.min(Number(a["stop"]), start >= 0 ? start + MAX_ITEMS - 1 : Number(a["stop"]));
      return {
        items: z
          .array(z.string())
          .parse(await r.read("LRANGE", String(a["key"]), String(start), String(stop)))
          .slice(0, MAX_ITEMS),
      };
    },
  }),
  sourceTool<RedisReader>({
    name: "redis_smembers",
    description: `Members of a set (up to ${MAX_ITEMS}, via SSCAN).`,
    input: z.object({ key }),
    run: async (r, a) => {
      const k = String(a["key"]);
      const size = z.number().parse(await r.read("SCARD", k));
      const members = await scanAll(r, "SSCAN", k, MAX_ITEMS);
      return { size, members, truncated: size > members.length };
    },
  }),
  sourceTool<RedisReader>({
    name: "redis_zrange",
    description: `Members of a sorted set by rank, with scores (at most ${MAX_ITEMS}).`,
    input: z.object({
      key,
      start: z.number().int().min(0).default(0),
      stop: z
        .number()
        .int()
        .min(0)
        .default(MAX_ITEMS - 1),
    }),
    run: async (r, a) => {
      const start = Number(a["start"]);
      const stop = Math.min(Number(a["stop"]), start + MAX_ITEMS - 1);
      const flat = z
        .array(z.string())
        .parse(await r.read("ZRANGE", String(a["key"]), String(start), String(stop), "WITHSCORES"));
      const members: { member: string; score: number }[] = [];
      for (let i = 0; i + 1 < flat.length; i += 2)
        members.push({ member: flat[i] ?? "", score: Number(flat[i + 1]) });
      return { members };
    },
  }),
  sourceTool<RedisReader>({
    name: "redis_info",
    description:
      "Server info for one section (server, clients, memory, stats, replication, keyspace, errorstats: error counts by type).",
    input: z.object({
      section: z.enum(["server", "clients", "memory", "stats", "replication", "keyspace", "errorstats"]),
    }),
    run: async (r, a) => z.string().parse(await r.read("INFO", String(a["section"]))),
  }),
  sourceTool<RedisReader>({
    name: "redis_memory_usage",
    description: "Bytes a key and its value use.",
    input: z.object({ key }),
    run: async (r, a) => ({ bytes: reply.parse(await r.read("MEMORY", "USAGE", String(a["key"]))) }),
  }),
];

const isReadCommand = (value: string): value is ReadCommand =>
  (READ_COMMANDS as readonly string[]).includes(value);

/** Every tool takes `db` (run 97dbc07c: the app lived in db1 while the tools could only read the URL's db0). */
const withDb = (spec: SourceToolSpec<RedisReader>): SourceToolSpec<RedisDatabases> => ({
  ...spec,
  input: spec.input.extend({ db: dbArg }),
  run: async (databases, args, scope) =>
    spec.run(await databases.db(args["db"] as number | undefined), args, scope),
});

export const redisConnector: Connector<"redis", RedisDatabases> = {
  kind: "redis",
  open: async (_source, secrets): Promise<OpenConnection<RedisDatabases>> => {
    // Loaded on first use.
    const { createClient } = await import("redis");
    const url = secrets["url"] ?? "";
    const own = redisDefaultDb(url);
    type Client = ReturnType<typeof createClient>;
    const connect = async (db: number): Promise<Client> => {
      const client = createClient({
        url,
        name: "tracewise-read-only",
        socket: { connectTimeout: 10_000, reconnectStrategy: false },
      });
      client.on("error", () => undefined);
      await client.connect();
      // Choosing the database is the app's setup of the connection, never a command an agent sends.
      if (db !== own) await client.SELECT(db);
      return client;
    };
    const readerOf = (client: Client): RedisReader => ({
      read: (command, ...args) => {
        // Defence in depth: even a typo in this file can't send anything outside the allowlist.
        if (!isReadCommand(command)) throw new Error(`Refused Redis command ${String(command)}.`);
        return client.sendCommand([command, ...args]);
      },
    });
    const clients = new Map<number, Promise<Client>>([[own, Promise.resolve(await connect(own))]]);
    const clientFor = (db: number): Promise<Client> => {
      const known = clients.get(db);
      if (known) return known;
      const opened = connect(db);
      clients.set(db, opened);
      // A failed connect isn't kept: the next call tries again.
      opened.catch(() => clients.delete(db));
      return opened;
    };
    return {
      handle: { db: async (db) => readerOf(await clientFor(db ?? own)) },
      close: async () => {
        const opened = await Promise.allSettled(clients.values());
        await Promise.all(
          opened.flatMap((o) => (o.status === "fulfilled" ? [o.value.close().catch(() => undefined)] : [])),
        );
      },
    };
  },
  test: async (databases, scope): Promise<ConnectionTestResult> => {
    const r = await databases.db(undefined);
    await r.read("PING");
    const info = z.string().parse(await r.read("INFO", "server"));
    const version = /redis_version:(\S+)/.exec(info)?.[1] ?? "?";
    const user = await r.read("ACL", "WHOAMI").catch(() => "default");
    const rules = await r.read("ACL", "GETUSER", String(user)).catch(() => null);
    const canWrite = !JSON.stringify(rules ?? "").includes("-@write");
    return {
      ok: true,
      summary: `Redis ${version} · user ${String(user)}`,
      warnings:
        canWrite && scope.environment !== "local"
          ? ["This user can write: an ACL user with -@write would be safer."]
          : [],
    };
  },
  tools: TOOLS.map(withDb),
};
