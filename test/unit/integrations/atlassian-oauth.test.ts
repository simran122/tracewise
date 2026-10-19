import { describe, expect, it } from "vitest";
import { AtlassianUnavailableError, ValidationError } from "../../../src/server/core/errors.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import {
  AtlassianConnection,
  PendingAuthorization,
} from "../../../src/server/integrations/atlassian-connection.js";
import {
  AtlassianMcpClient,
  type AtlassianReadTool,
} from "../../../src/server/integrations/atlassian-mcp-client.js";
import { AtlassianMcpSession } from "../../../src/server/integrations/atlassian-mcp-session.js";
import {
  ATLASSIAN_ACCOUNTS,
  ATLASSIAN_JIRA_WRITE_SCOPES,
  ATLASSIAN_READ_SCOPES,
  ATLASSIAN_REQUESTED_SCOPES,
  ATLASSIAN_REQUIRED_SCOPES,
  JIRA_OAUTH_CALLBACK_PATH,
  KeychainOAuthProvider,
} from "../../../src/server/integrations/atlassian-oauth.js";
import {
  ConnectionAwareJiraGateway,
  type JiraGateway,
} from "../../../src/server/integrations/jira-gateway.js";
import {
  CapturingOpener,
  FakeAtlassianTools,
  MCP_URL,
  fakeAtlassianOAuth,
} from "../../support/fake-atlassian.js";
import { FixedClock, silentLogger } from "../../support/fakes.js";

const REDIRECT = `http://localhost:4317${JIRA_OAUTH_CALLBACK_PATH}`;
const READ_SCOPE = ATLASSIAN_READ_SCOPES.join(" ");
const REQUESTED_SCOPE = ATLASSIAN_REQUESTED_SCOPES.join(" ");

const setUp = (oauth = fakeAtlassianOAuth()) => {
  const secrets = new MemorySecretStore();
  const clock = new FixedClock();
  const provider = new KeychainOAuthProvider(secrets, { redirectUrl: REDIRECT }, clock);
  const opener = new CapturingOpener();
  const tools = new FakeAtlassianTools();
  const connection = new AtlassianConnection({
    provider,
    tools,
    secrets,
    opener,
    serverUrl: new URL(MCP_URL),
    clock,
    logger: silentLogger(),
    fetch: oauth.fetch,
  });
  return { secrets, clock, provider, opener, tools, connection, oauth };
};

describe("KeychainOAuthProvider", () => {
  it("saves and loads client info, tokens and the PKCE verifier through the SecretStore", async () => {
    const { secrets, clock } = setUp();
    const provider = new KeychainOAuthProvider(secrets, { redirectUrl: REDIRECT }, clock);
    await provider.saveClientInformation({ client_id: "c-1", redirect_uris: [REDIRECT] });
    await provider.saveTokens({ access_token: "a".repeat(4723), token_type: "Bearer", expires_in: 3600 });
    await provider.saveCodeVerifier("verifier-1");

    // A fresh instance (a restart) reads them back from the store, not from memory.
    const reloaded = new KeychainOAuthProvider(secrets, { redirectUrl: REDIRECT }, clock);
    expect((await reloaded.clientInformation())?.client_id).toBe("c-1");
    expect((await reloaded.tokens())?.access_token).toHaveLength(4723);
    expect(await reloaded.codeVerifier()).toBe("verifier-1");
    expect(await reloaded.expiresWithin(60_000)).toBe(false);
    clock.advance(3550_000);
    expect(await reloaded.expiresWithin(60_000)).toBe(true);

    await reloaded.forget();
    for (const account of [
      ATLASSIAN_ACCOUNTS.client,
      ATLASSIAN_ACCOUNTS.tokens,
      ATLASSIAN_ACCOUNTS.verifier,
    ]) {
      expect(await secrets.get(account)).toBeNull();
    }
    expect(await reloaded.hasTokens()).toBe(false);
  });

  it("asks for the read scopes plus Jira write only, as a public PKCE client with the configured redirect", () => {
    const { provider } = setUp();
    expect(provider.clientMetadata).toMatchObject({
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      scope: REQUESTED_SCOPE,
    });
    expect(ATLASSIAN_JIRA_WRITE_SCOPES).toEqual(["write:jira:agent-interface"]);
    expect(ATLASSIAN_REQUESTED_SCOPES).toEqual([...ATLASSIAN_READ_SCOPES, "write:jira:agent-interface"]);
    // No delete, manage, or another product's write; the read set changes nothing.
    expect(ATLASSIAN_REQUESTED_SCOPES.filter((scope) => /^(write|delete|manage):/.test(scope))).toEqual([
      "write:jira:agent-interface",
    ]);
    expect(ATLASSIAN_READ_SCOPES.filter((scope) => /^(write|delete|manage):/.test(scope))).toEqual([]);
    expect(ATLASSIAN_READ_SCOPES).toEqual(expect.arrayContaining([...ATLASSIAN_REQUIRED_SCOPES]));
    // Atlassian rejects Accept for the Jira-only set (invalid_request, 2026-10-20), so the other reads are asked too.
    expect(ATLASSIAN_READ_SCOPES).toEqual(
      expect.arrayContaining([
        "read:account",
        "read:confluence:agent-interface",
        "search:rovo:agent-interface",
      ]),
    );
  });

  it("treats a registration made for other scopes or another redirect as none", async () => {
    const { secrets, clock } = setUp();
    const provider = new KeychainOAuthProvider(secrets, { redirectUrl: REDIRECT }, clock);
    await provider.saveClientInformation({ client_id: "c-1", redirect_uris: [REDIRECT] });
    expect(JSON.parse((await secrets.get(ATLASSIAN_ACCOUNTS.client)) ?? "{}")).toMatchObject({
      scope: REQUESTED_SCOPE,
    });

    const stale = (client: object) => secrets.set(ATLASSIAN_ACCOUNTS.client, JSON.stringify(client));
    const reload = () =>
      new KeychainOAuthProvider(secrets, { redirectUrl: REDIRECT }, clock).clientInformation();
    // Saved before the scope was stamped (Atlassian doesn't echo it), for the old scopes, or another redirect.
    await stale({ client_id: "c-old", redirect_uris: [REDIRECT] });
    expect(await reload()).toBeUndefined();
    await stale({
      client_id: "c-old",
      redirect_uris: [REDIRECT],
      scope: ATLASSIAN_REQUIRED_SCOPES.join(" "),
    });
    expect(await reload()).toBeUndefined();
    // Registered for the read scopes only, before Jira write was asked for (your stored client, 2026-10-20).
    await stale({ client_id: "c-old", redirect_uris: [REDIRECT], scope: READ_SCOPE });
    expect(await reload()).toBeUndefined();
    await stale({ client_id: "c-old", redirect_uris: ["http://127.0.0.1:4317/x"], scope: REQUESTED_SCOPE });
    expect(await reload()).toBeUndefined();
    await stale({ client_id: "c-now", redirect_uris: [REDIRECT], scope: REQUESTED_SCOPE });
    expect((await reload())?.client_id).toBe("c-now");
  });

  it("never starts a consent flow from a background read", () => {
    const { provider } = setUp();
    expect(() => provider.state()).toThrow(AtlassianUnavailableError);
    expect(() => {
      provider.redirectToAuthorization();
    }).toThrow(AtlassianUnavailableError);
  });
});

describe("AtlassianMcpClient", () => {
  it("refuses any tool that isn't a read (Jira writes too, whatever the token allows), before a request", async () => {
    const { provider } = setUp();
    let requests = 0;
    const client = new AtlassianMcpClient(
      new AtlassianMcpSession({
        serverUrl: new URL(MCP_URL),
        provider,
        fetch: () => {
          requests += 1;
          return Promise.resolve(new Response("{}"));
        },
      }),
    );
    for (const write of [
      "addOrEditJiraIssueComment",
      "executeRead",
      "executeDestructive",
      "addCommentToJiraIssue",
      "transitionJiraIssue",
      "editJiraIssue",
      "createJiraIssue",
      "executeWrite",
    ]) {
      await expect(
        client.call(write as AtlassianReadTool, { cloudId: "c", issueIdOrKey: "ABC-1" }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(requests).toBe(0);
  });

  it("says Atlassian isn't connected, without a request, when there's no login", async () => {
    const { provider } = setUp();
    let requests = 0;
    const client = new AtlassianMcpClient(
      new AtlassianMcpSession({
        serverUrl: new URL(MCP_URL),
        provider,
        fetch: () => {
          requests += 1;
          return Promise.resolve(new Response("{}"));
        },
      }),
    );
    await expect(client.call("atlassianUserInfo", {})).rejects.toThrow(/isn't connected/);
    expect(requests).toBe(0);
  });
});

describe("Atlassian connect flow", () => {
  it("opens a consent URL with exactly Tracewise's scopes, PKCE S256, the redirect and a state", async () => {
    const { connection, opener, oauth } = setUp();
    await connection.connect();

    const url = opener.last;
    expect(url.origin + url.pathname).toBe("https://auth.atlassian.test/tenant-1/authorize");
    // Exactly the reads plus Jira write, though the server publishes deletes and other writes too.
    expect(url.searchParams.get("scope")).toBe(REQUESTED_SCOPE);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("client_id")).toBe("tracewise-client-1");
    expect(url.searchParams.get("state")).toMatch(/^[\w-]{43}$/);
    // Registered as a public client for exactly those scopes.
    const registration = oauth.requests.find((request) => request.url.endsWith("/register"));
    expect(JSON.parse(registration?.body ?? "{}")).toMatchObject({
      token_endpoint_auth_method: "none",
      redirect_uris: [REDIRECT],
      scope: REQUESTED_SCOPE,
    });
  });

  it("registers again when the stored client was registered for the read scopes only", async () => {
    const { connection, opener, oauth, secrets } = setUp();
    await secrets.set(
      ATLASSIAN_ACCOUNTS.client,
      JSON.stringify({ client_id: "old-client", redirect_uris: [REDIRECT], scope: READ_SCOPE }),
    );
    await connection.connect();

    const registration = oauth.requests.find((request) => request.url.endsWith("/register"));
    expect(JSON.parse(registration?.body ?? "{}")).toMatchObject({ scope: REQUESTED_SCOPE });
    expect(opener.last.searchParams.get("client_id")).toBe("tracewise-client-1");
  });

  it("exchanges the code once for tokens, then reports the site and Jira write", async () => {
    const { connection, opener, oauth, secrets } = setUp();
    const events: unknown[] = [];
    connection.subscribe((status) => events.push(status));
    await connection.connect();
    const state = opener.last.searchParams.get("state") ?? "";
    await connection.complete({ state, code: "code-1" });

    const exchange = oauth.requests.find((request) => request.url.endsWith("/token"));
    const form = new URLSearchParams(exchange?.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("code-1");
    expect(form.get("code_verifier")).toMatch(/^[\w.~-]{43,128}$/);
    // atlassianUserInfo answers the account id only (the real v2 shape), so there's no email to show.
    expect(await connection.status()).toEqual({
      connected: true,
      jiraWrite: true,
      site: "acme.atlassian.net",
    });
    expect(events).toEqual([{ connected: true, jiraWrite: true, site: "acme.atlassian.net" }]);
    // Recorded with the profile: after a restart (a fresh connection), status still knows.
    const restarted = new AtlassianConnection({
      provider: new KeychainOAuthProvider(secrets, { redirectUrl: REDIRECT }, new FixedClock()),
      tools: new FakeAtlassianTools(),
      secrets,
      opener,
      serverUrl: new URL(MCP_URL),
      clock: new FixedClock(),
      logger: silentLogger(),
    });
    expect((await restarted.status()).jiraWrite).toBe(true);
    expect(await secrets.get(ATLASSIAN_ACCOUNTS.verifier)).toBeNull();

    // The same state again is refused: single use.
    await expect(connection.complete({ state, code: "code-1" })).rejects.toThrow(/isn't valid/);

    await connection.disconnect();
    expect(await connection.status()).toEqual({ connected: false, jiraWrite: false });
    for (const account of Object.values(ATLASSIAN_ACCOUNTS)) expect(await secrets.get(account)).toBeNull();
  });

  const connectGranting = async (grantedScope: string) => {
    const flow = setUp(fakeAtlassianOAuth({ grantedScope }));
    await flow.connection.connect();
    const done = flow.connection.complete({
      state: flow.opener.last.searchParams.get("state") ?? "",
      code: "c",
    });
    return { ...flow, done };
  };

  it("accepts a grant without Jira write (reads only) or without another product's read scope", async () => {
    const readOnly = await connectGranting(READ_SCOPE);
    await readOnly.done;
    expect(await readOnly.connection.status()).toMatchObject({ connected: true, jiraWrite: false });

    const withoutLoom = ATLASSIAN_REQUESTED_SCOPES.filter((scope) => scope !== "read:loom:agent-interface");
    const noLoom = await connectGranting(withoutLoom.join(" "));
    await noLoom.done;
    expect(await noLoom.connection.status()).toMatchObject({ connected: true, jiraWrite: true });
  });

  it.each(["delete:jira:agent-interface", "manage:jira:agent-interface", "write:confluence:agent-interface"])(
    "refuses a grant with the unrequested %s and drops the tokens",
    async (extra) => {
      const wider = await connectGranting(`${REQUESTED_SCOPE} ${extra}`);
      await expect(wider.done).rejects.toThrow(`Atlassian granted unrequested ${extra}.`);
      expect(await wider.provider.tokens()).toBeUndefined();
      expect(await wider.connection.status()).toMatchObject({ connected: false, jiraWrite: false });
    },
  );

  it("reports narrowed scopes by name and keeps no tokens", async () => {
    const { connection, opener } = setUp(fakeAtlassianOAuth({ grantedScope: "read:me offline_access" }));
    await connection.connect();
    await expect(
      connection.complete({ state: opener.last.searchParams.get("state") ?? "", code: "c" }),
    ).rejects.toThrow("Atlassian didn't grant read:jira:agent-interface, search:jira:agent-interface.");
    const status = await connection.status();
    expect(status.connected).toBe(false);
    expect(status.error).toContain("didn't grant read:jira:agent-interface");
  });

  it("reports Atlassian's refusal from the consent page", async () => {
    const { connection, opener } = setUp();
    await connection.connect();
    await expect(
      connection.complete({
        state: opener.last.searchParams.get("state") ?? "",
        error: "invalid_scope",
        error_description: "Scope not allowed",
      }),
    ).rejects.toThrow("Atlassian didn't connect: Scope not allowed.");
    expect((await connection.status()).error).toBe("Atlassian didn't connect: Scope not allowed.");
  });

  it("the selecting gateway switches to the direct login after connect and back after disconnect", async () => {
    const { connection, opener } = setUp();
    const named = (name: string): JiraGateway => ({
      myTickets: () => Promise.resolve([{ key: `${name}-1`, summary: "", status: "", project: name }]),
      ticket: () => Promise.resolve({ ticket: null, currentUserAccountId: null }),
    });
    const gateway = new ConnectionAwareJiraGateway(named("MCP"), named("CLAUDE"), () =>
      connection.isConnected(),
    );
    const first = async (): Promise<string | undefined> => (await gateway.myTickets())[0]?.key;

    expect(await first()).toBe("CLAUDE-1");
    await connection.connect();
    await connection.complete({ state: opener.last.searchParams.get("state") ?? "", code: "c" });
    expect(await first()).toBe("MCP-1");
    await connection.disconnect();
    expect(await first()).toBe("CLAUDE-1");
  });
});

describe("OAuth callback state", () => {
  it("rejects missing, unknown, reused and expired states", () => {
    const clock = new FixedClock();
    const pending = new PendingAuthorization(clock);

    expect(() => {
      pending.consume(undefined);
    }).toThrow(/without its state/);
    const state = pending.issue();
    expect(() => {
      pending.consume("someone-elses-state");
    }).toThrow(/isn't valid/);
    pending.consume(state);
    expect(() => {
      pending.consume(state);
    }).toThrow(/isn't valid/);

    const late = pending.issue();
    clock.advance(10 * 60_000 + 1);
    expect(() => {
      pending.consume(late);
    }).toThrow(/longer than 10 minutes/);
    // A newer flow replaces the older one (its PKCE verifier is gone).
    const older = pending.issue();
    pending.issue();
    expect(() => {
      pending.consume(older);
    }).toThrow(/isn't valid/);
  });
});
