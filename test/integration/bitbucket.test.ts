import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { FakeClaudeLauncher } from "../support/fake-claude.js";
import { sampleShopBehaviour } from "../support/sample-shop-run.js";

const TOKEN = "CANARY-bitbucket-token-7e2a";

let server: ServerContainer | null = null;

afterEach(async () => {
  await server?.http.close();
  server = null;
});

describe("Bitbucket access token (Settings → Bitbucket)", () => {
  it("saves the token to the Keychain only, reports just whether it's set, and forgets it", async () => {
    const secrets = new MemorySecretStore();
    server = createServerContainer({
      env: { DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-bb-")), DEBUG_AGENT_LOG_LEVEL: "error" },
      logSink: { write: () => undefined },
      launcher: new FakeClaudeLauncher(sampleShopBehaviour),
      databasePath: ":memory:",
      passwordHasher: fastPasswordHasher(),
      secrets,
    });
    const s = server;
    const headers = await setUpAccount(s.http);
    const status = async (): Promise<unknown> =>
      (await s.http.inject({ method: "GET", url: "/api/bitbucket", headers })).json();

    expect(await status()).toEqual({ configured: false });

    const saved = await s.http.inject({
      method: "PUT",
      url: "/api/bitbucket",
      headers,
      payload: { token: ` ${TOKEN} ` },
    });
    expect(saved.statusCode).toBe(204);
    expect(await status()).toEqual({ configured: true });
    expect(await secrets.get("integrations/bitbucket/token")).toBe(TOKEN);

    const audit = s.database
      .all("SELECT payload_json FROM audit_log", z.object({ payload_json: z.string() }))
      .map((row) => row.payload_json)
      .join("\n");
    expect(audit).toContain('"saved":true');
    expect(audit).not.toContain(TOKEN);

    const empty = await s.http.inject({
      method: "PUT",
      url: "/api/bitbucket",
      headers,
      payload: { token: "" },
    });
    expect(empty.statusCode).toBe(400);

    const forgot = await s.http.inject({ method: "DELETE", url: "/api/bitbucket", headers });
    expect(forgot.statusCode).toBe(204);
    expect(await status()).toEqual({ configured: false });
  });
});
