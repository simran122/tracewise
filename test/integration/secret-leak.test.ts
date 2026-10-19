import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { TRIAGE_AGENT_NAME } from "../../src/shared/constants.js";
import type { ApprovalDto, RunSummary } from "../../src/shared/schemas/api.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import {
  type FakeSession,
  FakeClaudeLauncher,
  type PromptDecision,
  toolResult,
  toolUse,
} from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";
import {
  CapturingOpener,
  FakeAtlassianTools,
  FakeJiraWriter,
  fakeAtlassianOAuth,
} from "../support/fake-atlassian.js";

const { utils } = ssh2;

/**
 * PLAN G5b: secrets never reach agents or anything they or you can read back. Every secret field of every kind holds a
 * canary; data tools are called for real (they fail against closed ports with the secret in their connection
 * details), the agent repeats what it got, and then everything the run produced is searched for the canaries.
 */
const CANARY = {
  postgres: "CANARY-pg-7f3a",
  mongodb: "CANARY-mongo-91bc",
  redis: "CANARY-redis-44de",
  coroot: "CANARY-coroot-key-0c55",
  sshKey: "CANARY-sshkey-b812",
  passphrase: "CANARY-pass-6e09",
  sshPassword: "CANARY-sshpw-23aa",
  savedKeyPassphrase: "CANARY-savedpass-71fa",
  kubeToken: "CANARY-kube-token-5b2e",
  // Tracewise's own Atlassian login: OAuth tokens from the (fake) token endpoint, stored only in the Keychain.
  atlassianAccess: "CANARY-atlassian-access-c4d1",
  atlassianRefresh: "CANARY-atlassian-refresh-88b0",
} as const;

/** A real key saved once in Settings → SSH keys, protected by a canary passphrase, used by a server source. */
const SAVED_KEY = utils.generateKeyPairSync("ed25519", {
  passphrase: CANARY.savedKeyPassphrase,
  cipher: "aes256-cbc",
  rounds: 16,
});
/** A slice of the saved key's encrypted body: no copy of the key may leave the Keychain either. */
const SAVED_KEY_BODY = SAVED_KEY.private.split("\n")[2] ?? "";

const PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA${CANARY.sshKey}AAAA\n-----END OPENSSH PRIVATE KEY-----`;

/** Closed local ports fail fast; every secret is in what the connector sends. */
const SOURCES = [
  {
    body: { name: "Orders DB", kind: "postgres", settings: {} },
    secrets: { connectionString: `postgres://app:${CANARY.postgres}@127.0.0.1:1/shop` },
  },
  {
    body: { name: "Catalog", kind: "mongodb", settings: { database: "shop" } },
    secrets: { connectionString: `mongodb://app:${CANARY.mongodb}@127.0.0.1:1/shop` },
  },
  {
    body: { name: "Cache", kind: "redis", settings: {} },
    secrets: { url: `redis://:${CANARY.redis}@127.0.0.1:1/0` },
  },
  {
    body: { name: "Coroot", kind: "coroot", settings: { url: "http://127.0.0.1:1", project: "shop" } },
    secrets: { apiKey: CANARY.coroot },
  },
  {
    body: { name: "Web box", kind: "server", settings: { host: "127.0.0.1", port: 1, username: "deploy" } },
    secrets: { privateKey: PRIVATE_KEY, passphrase: CANARY.passphrase, password: CANARY.sshPassword },
  },
  {
    body: { name: "Cluster", kind: "kubernetes", settings: { namespace: "shop" } },
    secrets: {
      kubeconfig: [
        "apiVersion: v1",
        "kind: Config",
        "clusters: [{ name: c, cluster: { server: 'https://127.0.0.1:1' } }]",
        `users: [{ name: u, user: { token: '${CANARY.kubeToken}' } }]`,
        "contexts: [{ name: x, context: { cluster: c, user: u } }]",
        "current-context: x",
      ].join("\n"),
    },
  },
] as const;

/** Mongo waits out its server selection timeout, so it isn't called; its secret is still planted everywhere else. */
const CALLS: readonly { readonly name: string; readonly args: Record<string, unknown> }[] = [
  { name: "data_sources_list", args: {} },
  { name: "pg_query", args: { source: "orders-db", sql: "SELECT 1" } },
  { name: "redis_get", args: { source: "cache", key: "x" } },
  { name: "coroot_list_applications", args: { source: "coroot" } },
  { name: "server_log_targets", args: { source: "web-box" } },
  { name: "server_log_targets", args: { source: "key-box" } },
  { name: "k8s_pods", args: { source: "cluster" } },
];

let server: ServerContainer | null = null;

afterEach(async () => {
  await server?.runs.stopAll();
  await server?.http.close();
  server = null;
});

describe("secret leak test (G5b)", () => {
  it("finds none of the planted secrets in anything the run produced", async () => {
    const logs: string[] = [];
    const dataResults: string[] = [];
    const mcpConfigs: string[] = [];
    const home = mkdtempSync(join(tmpdir(), "dbg-leak-"));

    // Triage also calls the data tools and repeats their answers in its own words, like a model quoting a tool.
    async function* leakyBehaviour(session: FakeSession): AsyncGenerator<Record<string, unknown>> {
      const config = session.spec.args[session.spec.args.indexOf("--mcp-config") + 1];
      if (config) mcpConfigs.push(readFileSync(config, "utf8"));
      const inner = sampleShopBehaviour(session);
      const first = await inner.next();
      if (!first.done) yield first.value;
      if (session.agent === TRIAGE_AGENT_NAME && session.resume === null) {
        for (const [i, call] of CALLS.entries()) {
          const id = `toolu_data_${String(i)}`;
          yield toolUse(id, `mcp__dbg-data__${call.name}`, call.args);
          const answer = await session.callData(call.name, call.args);
          dataResults.push(answer.text);
          yield toolResult(id, answer.text, answer.isError);
          yield {
            type: "assistant",
            session_id: session.sessionId,
            message: { content: [{ type: "text", text: `The ${call.name} tool said: ${answer.text}` }] },
          };
        }
      }
      yield* inner;
    }

    const launcher = new FakeClaudeLauncher(leakyBehaviour);
    const jiraWriter = new FakeJiraWriter();
    const opener = new CapturingOpener();
    const s = createServerContainer({
      env: { DEBUG_AGENT_HOME: home, DEBUG_AGENT_LOG_LEVEL: "debug", PATH: process.env["PATH"] },
      logSink: { write: (line) => logs.push(line) },
      launcher,
      databasePath: ":memory:",
      passwordHasher: fastPasswordHasher(),
      secrets: new MemorySecretStore(),
      atlassian: {
        fetch: fakeAtlassianOAuth({
          accessToken: CANARY.atlassianAccess,
          refreshToken: CANARY.atlassianRefresh,
        }).fetch,
        opener,
        tools: new FakeAtlassianTools(),
        writer: jiraWriter,
      },
    });
    server = s;
    const headers = await setUpAccount(s.http);
    // Connect Jira (consent → callback), so the OAuth tokens exist for the whole run.
    await s.http.inject({ method: "POST", url: "/api/jira/connect", headers });
    const callbackPage = (
      await s.http.inject({
        method: "GET",
        url: `/api/jira/oauth/callback?code=c&state=${encodeURIComponent(opener.last.searchParams.get("state") ?? "")}`,
      })
    ).body;
    expect(callbackPage).toContain("You can close this tab");
    launcher.attach(
      async (token, toolName, input) =>
        (
          await s.http.inject({
            method: "POST",
            url: "/internal/permission",
            headers: { "x-dbg-session": token },
            payload: { toolName, input, toolUseId: null },
          })
        ).json<PromptDecision>(),
      undefined,
      async (token, name, args) =>
        (
          await s.http.inject({
            method: "POST",
            url: "/internal/data/call",
            headers: { "x-dbg-session": token },
            payload: { name, arguments: args },
          })
        ).json<{ text: string; isError: boolean }>(),
    );
    await s.http.inject({
      method: "PUT",
      url: "/api/projects/sample-shop",
      headers,
      payload: sampleShopProject,
    });

    const savedKey = await s.http.inject({
      method: "POST",
      url: "/api/ssh-keys",
      headers,
      payload: { name: "Work key", privateKey: SAVED_KEY.private, passphrase: CANARY.savedKeyPassphrase },
    });
    expect(savedKey.statusCode).toBe(201);
    const base = "/api/projects/sample-shop/environments/local/data-sources";
    const keyBox = await s.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: {
        name: "Key box",
        kind: "server",
        settings: { host: "127.0.0.1", port: 1, username: "deploy", sshKeyId: "work-key" },
      },
    });
    expect(keyBox.json<{ ready: boolean }>().ready).toBe(true);
    for (const source of SOURCES) {
      const created = await s.http.inject({ method: "POST", url: base, headers, payload: source.body });
      const { id } = created.json<{ id: string }>();
      for (const [field, value] of Object.entries(source.secrets)) {
        const saved = await s.http.inject({
          method: "PUT",
          url: `${base}/${id}/credentials/${field}`,
          headers,
          payload: { value },
        });
        expect(saved.statusCode, `${id}/${field}`).toBe(200);
      }
    }
    const tested = await Promise.all(
      ["orders-db", "cache", "coroot", "web-box", "key-box"].map(
        async (id) => (await s.http.inject({ method: "POST", url: `${base}/${id}/test`, headers })).body,
      ),
    );

    const run = (
      await s.http.inject({
        method: "POST",
        url: "/api/runs",
        headers,
        payload: {
          projectId: "sample-shop",
          environment: "local",
          problem: "Cart crashes on null.toFixed",
          sandbox: false,
          // Started from a Jira ticket, so Jira drafts (and, below, approved Jira writes) are in the flow too.
          triggerKind: "jira",
          triggerReference: "ABC-123",
        },
      })
    ).json<RunSummary>();
    for (let attempt = 0; attempt < 400; attempt++) {
      const [pending] = (
        await s.http.inject({ method: "GET", url: "/api/approvals?status=pending&kinds=tool", headers })
      ).json<ApprovalDto[]>();
      if (pending) {
        await s.http.inject({
          method: "POST",
          url: `/api/approvals/${pending.id}/decision`,
          headers,
          payload: { approve: true },
        });
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    await s.runs.settled(run.id);
    const jiraDrafts = (
      await s.http.inject({
        method: "GET",
        url: "/api/approvals?status=pending&kinds=jiraComment,jiraTransition",
        headers,
      })
    ).json<ApprovalDto[]>();
    expect(jiraDrafts.length).toBeGreaterThan(0);
    for (const draft of jiraDrafts) {
      const sent = await s.http.inject({
        method: "POST",
        url: `/api/approvals/${draft.id}/decision`,
        headers,
        payload: { approve: true },
      });
      expect(sent.json<ApprovalDto>().jiraAction?.state).toBe("sent");
    }
    expect(jiraWriter.writes.length).toBe(jiraDrafts.length);
    expect(dataResults).toHaveLength(CALLS.length);
    // Each call reached its connector and failed there (closed ports), not at the door.
    expect(dataResults.slice(1, -1)).toEqual([
      "connect ECONNREFUSED 127.0.0.1:1",
      "connect ECONNREFUSED 127.0.0.1:1",
      // fetch refuses port 1 itself ("bad port"); the cause is shown now, not just "fetch failed".
      "fetch failed: bad port",
      "The saved private key can't be used: it isn't a valid key, or the passphrase is wrong.",
      // The saved key decrypts with its passphrase and reaches the (closed) server port.
      "connect ECONNREFUSED 127.0.0.1:1",
    ]);
    // The kubeconfig parsed and the call went out (refused as a "bad port"); the token never comes back.
    expect(dataResults.at(-1)).toBe("fetch failed: bad port");

    // The live streams, read over a real connection like the dashboard does.
    await s.http.listen({ port: 0, host: "127.0.0.1" });
    const origin = `http://127.0.0.1:${(s.http.server.address() as AddressInfo).port}`;
    const readStream = async (path: string): Promise<string> => {
      const controller = new AbortController();
      const response = await fetch(`${origin}${path}`, { headers, signal: controller.signal });
      const reader = response.body?.getReader();
      let text = "";
      const stop = setTimeout(() => {
        controller.abort();
      }, 400);
      try {
        for (;;) {
          const chunk = await reader?.read();
          if (!chunk || chunk.done) break;
          text += new TextDecoder().decode(z.instanceof(Uint8Array).parse(chunk.value));
        }
      } catch {
        // Aborted after the replay: everything stored has been sent.
      } finally {
        clearTimeout(stop);
      }
      return text;
    };

    const api = await Promise.all(
      [
        "/api/runs",
        `/api/runs/${run.id}`,
        `/api/runs/${run.id}/rca.md`,
        "/api/approvals",
        "/api/projects",
        "/api/projects/sample-shop/data-sources",
        "/api/memory",
        "/api/settings",
        "/api/ssh-keys",
        "/api/jira/connection",
        "/api/jira/my-work",
      ].map(async (url) => (await s.http.inject({ method: "GET", url, headers })).body),
    );
    const tables = s.database
      .all("SELECT name FROM sqlite_master WHERE type = 'table'", z.object({ name: z.string() }))
      .map((t) => t.name)
      .filter((name) => !name.startsWith("fix_memory_")); // FTS5 shadow tables; fix_memory itself is read
    const sqlite = tables.map(
      (name) =>
        `${name}: ${JSON.stringify(s.database.all(`SELECT * FROM "${name}"`, z.record(z.string(), z.unknown())))}`,
    );

    const places: Readonly<Record<string, readonly string[]>> = {
      "process argv": launcher.launched.map((spec) => spec.args.join(" ")),
      "process env": launcher.launched.map((spec) => JSON.stringify(spec.env)),
      "process stdin (prompts)": launcher.launched.map((spec) => spec.stdin),
      "MCP config files": mcpConfigs,
      "data tool results": dataResults,
      "Test connection results": tested,
      "SQLite (every table)": sqlite,
      "server logs": logs,
      "run event stream (SSE)": [await readStream(`/api/runs/${run.id}/events`)],
      "app event stream (SSE)": [await readStream("/api/events")],
      "API responses": api,
      "OAuth callback page": [callbackPage],
      "Jira writes (Atlassian MCP)": jiraWriter.writes.map((write) => JSON.stringify(write)),
    };
    const hits = Object.entries(places).flatMap(([place, texts]) =>
      Object.entries({ ...CANARY, savedKeyBody: SAVED_KEY_BODY }).flatMap(([secret, canary]) =>
        texts.some((text) => text.includes(canary)) ? [`${secret} in ${place}`] : [],
      ),
    );
    expect(hits).toEqual([]);
    // The scan really saw the run: its prompts, events and stored rows are there.
    expect(launcher.launched.length).toBeGreaterThan(3);
    expect(places["SQLite (every table)"]?.join("").includes("data_sources_list")).toBe(true);
    expect(places["run event stream (SSE)"]?.join("")).toContain("rcaReady");
    // …and the Atlassian login was live while it ran.
    expect(api.join("")).toContain('"connected":true');
  }, 60_000);
});
