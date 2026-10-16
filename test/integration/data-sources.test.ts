import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import type { DataSourceDto } from "../../src/shared/schemas/data-source.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { FakeClaudeLauncher, init } from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";

const CANARY = "postgres://app:CANARY-7f3a9c@db.internal:5432/shop";

let server: ServerContainer | null = null;

const start = async (launcher = new FakeClaudeLauncher(sampleShopBehaviour)) => {
  const secrets = new MemorySecretStore();
  server = createServerContainer({
    env: { DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-data-")), DEBUG_AGENT_LOG_LEVEL: "error" },
    logSink: { write: () => undefined },
    launcher,
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets,
  });
  const headers = await setUpAccount(server.http);
  await server.http.inject({
    method: "PUT",
    url: `/api/projects/${sampleShopProject.id}`,
    headers,
    payload: sampleShopProject,
  });
  return { s: server, headers, secrets };
};

const base = "/api/projects/sample-shop/environments/local/data-sources";

afterEach(async () => {
  await server?.runs.stopAll();
  await server?.http.close();
  server = null;
});

describe("data sources", () => {
  it("creates a source with a generated id and keeps credentials write-only", async () => {
    const { s, headers, secrets } = await start();
    const created = await s.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: { name: "Orders DB", kind: "postgres", settings: {} },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json<DataSourceDto>()).toMatchObject({
      id: "orders-db",
      kind: "postgres",
      ready: false,
      credentials: { connectionString: { saved: false, updatedAt: null } },
    });

    const saved = await s.http.inject({
      method: "PUT",
      url: `${base}/orders-db/credentials/connectionString`,
      headers,
      payload: { value: CANARY },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain("CANARY");
    expect(saved.json<DataSourceDto>()).toMatchObject({
      ready: true,
      credentials: { connectionString: { saved: true } },
    });
    expect(await secrets.get("sample-shop/local/orders-db/connectionString")).toBe(CANARY);

    const listed = await s.http.inject({
      method: "GET",
      url: "/api/projects/sample-shop/data-sources",
      headers,
    });
    expect(listed.body).not.toContain("CANARY");
    const audit = s.database.all(
      "SELECT payload_json FROM audit_log",
      z.object({ payload_json: z.string() }),
    );
    expect(audit.map((r) => r.payload_json).join("\n")).toContain("connectionString");
    expect(audit.map((r) => r.payload_json).join("\n")).not.toContain("CANARY");

    expect(
      (
        await s.http.inject({
          method: "PUT",
          url: `${base}/orders-db/credentials/nope`,
          headers,
          payload: { value: "x" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await s.http.inject({
          method: "PUT",
          url: `${base}/orders-db`,
          headers,
          payload: { name: "X", kind: "redis", settings: {} },
        })
      ).statusCode,
    ).toBe(400);

    const removed = await s.http.inject({ method: "DELETE", url: `${base}/orders-db`, headers });
    expect(removed.statusCode).toBe(204);
    expect(await secrets.get("sample-shop/local/orders-db/connectionString")).toBeNull();
  });

  it("pins a server's host key and its log targets, audited, and a new address needs trusting again", async () => {
    const { s, headers } = await start();
    const settings = { host: "10.0.0.5", port: 22, username: "deploy" };
    await s.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: { name: "Web box", kind: "server", settings },
    });
    const fingerprint = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU";

    const pinned = await s.http.inject({
      method: "PUT",
      url: `${base}/web-box/host-key`,
      headers,
      payload: { fingerprint },
    });
    expect(pinned.json<DataSourceDto>()).toMatchObject({ hostKey: fingerprint, logTargets: [] });
    expect(
      (
        await s.http.inject({
          method: "PUT",
          url: `${base}/web-box/host-key`,
          headers,
          payload: { fingerprint: "nope" },
        })
      ).statusCode,
    ).toBe(400);

    const targets = [
      { type: "docker", ref: "shop-api" },
      { type: "file", ref: "/var/log/nginx/error.log" },
    ];
    const saved = await s.http.inject({
      method: "PUT",
      url: `${base}/web-box/log-targets`,
      headers,
      payload: { targets },
    });
    expect(saved.json<DataSourceDto>().logTargets).toEqual(targets);
    const secretFile = await s.http.inject({
      method: "PUT",
      url: `${base}/web-box/log-targets`,
      headers,
      payload: { targets: [{ type: "file", ref: "/root/.ssh/id_rsa" }] },
    });
    expect(secretFile.statusCode).toBe(400);

    // Renaming keeps the pin and targets; a new host drops the pin (targets stay: they're names on the box).
    const renamed = await s.http.inject({
      method: "PUT",
      url: `${base}/web-box`,
      headers,
      payload: { name: "Web", kind: "server", settings },
    });
    expect(renamed.json<DataSourceDto>()).toMatchObject({ hostKey: fingerprint, logTargets: targets });
    const moved = await s.http.inject({
      method: "PUT",
      url: `${base}/web-box`,
      headers,
      payload: { name: "Web", kind: "server", settings: { ...settings, host: "10.0.0.6" } },
    });
    expect(moved.json<DataSourceDto>()).toMatchObject({ hostKey: null, logTargets: targets });

    const audit = s.database
      .all(
        "SELECT command, payload_json FROM audit_log",
        z.object({ command: z.string(), payload_json: z.string() }),
      )
      .map((r) => `${r.command} ${r.payload_json}`)
      .join("\n");
    expect(audit).toContain(`dataSource.hostKey.pin`);
    expect(audit).toContain(fingerprint);
    expect(audit).toContain("docker:shop-api");
  });

  it("needs a session and a real environment", async () => {
    const { s, headers } = await start();
    expect(
      (await s.http.inject({ method: "GET", url: "/api/projects/sample-shop/data-sources" })).statusCode,
    ).toBe(401);
    const missingEnv = await s.http.inject({
      method: "POST",
      url: "/api/projects/sample-shop/environments/production/data-sources",
      headers,
      payload: { name: "Prod", kind: "redis", settings: {} },
    });
    expect(missingEnv.statusCode).toBe(404);
  });

  it("lets a run's session list its sources through dbg-data, with no secret anywhere", async () => {
    // Hold triage open so the session (and its MCP config) is still alive while the test looks at them.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const launcher = new FakeClaudeLauncher(async function* (session) {
      yield init(session);
      await held;
    });
    const { s, headers } = await start(launcher);
    await s.http.inject({
      method: "POST",
      url: base,
      headers,
      payload: { name: "Orders DB", kind: "postgres", settings: {} },
    });
    await s.http.inject({
      method: "PUT",
      url: `${base}/orders-db/credentials/connectionString`,
      headers,
      payload: { value: CANARY },
    });
    await s.http.inject({
      method: "POST",
      url: "/api/runs",
      headers,
      payload: {
        projectId: "sample-shop",
        environment: "local",
        problem: "Cart crashes",
        sandbox: false,
        mode: "investigate",
      },
    });
    for (let i = 0; i < 100 && launcher.launched.length === 0; i++)
      await new Promise((r) => setTimeout(r, 10));

    const spec = launcher.launched[0];
    const configPath = spec?.args[spec.args.indexOf("--mcp-config") + 1] ?? "";
    const configText = readFileSync(configPath, "utf8");
    expect(configText).not.toContain("CANARY");
    expect(JSON.stringify(spec?.args)).not.toContain("CANARY");
    expect(JSON.stringify(spec?.env)).not.toContain("CANARY");

    const config = JSON.parse(configText) as { mcpServers: Record<string, { env: Record<string, string> }> };
    const token = config.mcpServers["dbg-data"]?.env["DBG_SESSION_TOKEN"] ?? "";
    const tools = await s.http.inject({
      method: "POST",
      url: "/internal/data/tools",
      headers: { "x-dbg-session": token },
    });
    expect(tools.json<{ tools: { name: string }[] }>().tools.map((t) => t.name)).toContain(
      "data_sources_list",
    );
    const listed = await s.http.inject({
      method: "POST",
      url: "/internal/data/call",
      headers: { "x-dbg-session": token },
      payload: { name: "data_sources_list", arguments: {} },
    });
    expect(listed.json()).toMatchObject({ isError: false });
    expect(listed.body).toContain("orders-db");
    expect(listed.body).not.toContain("CANARY");

    const forged = await s.http.inject({
      method: "POST",
      url: "/internal/data/call",
      headers: { "x-dbg-session": "forged" },
      payload: { name: "data_sources_list" },
    });
    expect(forged.json()).toEqual({ text: "Unknown session.", isError: true });

    // The real dbg-data process, spoken to over MCP stdio exactly as Claude Code does.
    const address = await s.http.listen({ host: "127.0.0.1", port: 0 });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", fileURLToPath(new URL("../../src/mcp/data-bridge.ts", import.meta.url))],
        env: { PATH: process.env["PATH"] ?? "", DBG_INTERNAL_URL: address, DBG_SESSION_TOKEN: token },
      }),
    );
    const listedTools = await client.listTools();
    expect(listedTools.tools.map((t) => t.name)).toContain("data_sources_list");
    const viaBridge = await client.callTool({ name: "data_sources_list", arguments: {} });
    expect(JSON.stringify(viaBridge.content)).toContain("orders-db");
    expect(JSON.stringify(viaBridge.content)).not.toContain("CANARY");
    await client.close();
    release();
  });
});
