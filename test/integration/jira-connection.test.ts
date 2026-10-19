import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { ATLASSIAN_ACCOUNTS } from "../../src/server/integrations/atlassian-oauth.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { CapturingOpener, FakeAtlassianTools, fakeAtlassianOAuth } from "../support/fake-atlassian.js";
import { FakeClaudeLauncher } from "../support/fake-claude.js";
import { sampleShopBehaviour } from "../support/sample-shop-run.js";

const ACCESS = "CANARY-atlassian-access-3f1c";
const REFRESH = "CANARY-atlassian-refresh-9d2e";

let server: ServerContainer | null = null;

afterEach(async () => {
  await server?.http.close();
  server = null;
});

describe("Jira login (Settings → Jira)", () => {
  it("connects through Atlassian's consent, reads Jira directly, reports status only, and disconnects", async () => {
    const secrets = new MemorySecretStore();
    const opener = new CapturingOpener();
    const tools = new FakeAtlassianTools();
    const launcher = new FakeClaudeLauncher(sampleShopBehaviour);
    server = createServerContainer({
      env: { DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-jira-")), DEBUG_AGENT_LOG_LEVEL: "error" },
      logSink: { write: () => undefined },
      launcher,
      databasePath: ":memory:",
      passwordHasher: fastPasswordHasher(),
      secrets,
      atlassian: {
        fetch: fakeAtlassianOAuth({ accessToken: ACCESS, refreshToken: REFRESH }).fetch,
        opener,
        tools,
      },
    });
    const s = server;
    const headers = await setUpAccount(s.http);
    const status = async (): Promise<string> =>
      (await s.http.inject({ method: "GET", url: "/api/jira/connection", headers })).body;

    expect(JSON.parse(await status())).toEqual({ connected: false, jiraWrite: false });
    // The connect route needs your dashboard session, like every /api route.
    expect((await s.http.inject({ method: "POST", url: "/api/jira/connect" })).statusCode).toBe(401);

    expect((await s.http.inject({ method: "POST", url: "/api/jira/connect", headers })).statusCode).toBe(202);
    const consent = opener.last;
    expect(consent.searchParams.get("redirect_uri")).toBe("http://localhost:4317/api/jira/oauth/callback");
    expect(consent.searchParams.get("code_challenge_method")).toBe("S256");
    const state = consent.searchParams.get("state") ?? "";

    // The callback works without the dashboard cookie, but only with the flow's state.
    const forged = await s.http.inject({ method: "GET", url: "/api/jira/oauth/callback?code=x&state=forged" });
    expect(forged.statusCode).toBe(400);
    expect(forged.body).toContain("isn&#39;t valid");
    const missing = await s.http.inject({ method: "GET", url: "/api/jira/oauth/callback?code=x" });
    expect(missing.statusCode).toBe(400);

    const back = await s.http.inject({
      method: "GET",
      url: `/api/jira/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`,
    });
    expect(back.statusCode).toBe(200);
    expect(back.headers["content-type"]).toContain("text/html");
    expect(back.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(back.body).toContain("You can close this tab");
    for (const secret of [ACCESS, REFRESH, "the-code", state]) expect(back.body).not.toContain(secret);

    const connected = await status();
    // Jira write was granted; the status says so, never with a token.
    expect(JSON.parse(connected)).toEqual({ connected: true, jiraWrite: true, site: "acme.atlassian.net" });
    for (const secret of [ACCESS, REFRESH]) expect(connected).not.toContain(secret);
    expect(await secrets.get(ATLASSIAN_ACCOUNTS.tokens)).toContain(ACCESS);

    // Reads now go straight to Atlassian's MCP tools: no Claude process starts.
    tools.calls.length = 0;
    const myWork = await s.http.inject({ method: "GET", url: "/api/jira/my-work", headers });
    expect(myWork.statusCode).toBe(200);
    expect(myWork.json<{ key: string }[]>().map((ticket) => ticket.key)).toEqual(["SIL-2"]);
    expect(tools.calls.map((call) => call.name)).toEqual(["searchJiraIssuesUsingJql"]);
    expect(launcher.launched.filter((spec) => spec.args.includes("--setting-sources"))).toEqual([]);

    expect((await s.http.inject({ method: "DELETE", url: "/api/jira/connection", headers })).statusCode).toBe(204);
    expect(JSON.parse(await status())).toEqual({ connected: false, jiraWrite: false });
    for (const account of Object.values(ATLASSIAN_ACCOUNTS)) expect(await secrets.get(account)).toBeNull();

    const audit = s.database.all(
      "SELECT command, payload_json, outcome FROM audit_log WHERE command LIKE 'jira.%' ORDER BY id",
      z.object({ command: z.string(), payload_json: z.string(), outcome: z.string() }),
    );
    expect(audit.map((row) => [row.command, row.outcome.startsWith("ok") ? "ok" : "error"])).toEqual([
      ["jira.connect", "ok"],
      ["jira.authorize", "error"],
      ["jira.authorize", "error"],
      ["jira.authorize", "ok"],
      ["jira.disconnect", "ok"],
    ]);
    const auditText = JSON.stringify(audit);
    for (const secret of [ACCESS, REFRESH, "the-code", state]) expect(auditText).not.toContain(secret);
  });
});
