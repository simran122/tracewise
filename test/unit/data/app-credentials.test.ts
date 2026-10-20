import { NO_DENIAL_REPORTS } from "../../support/fakes.js";
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProjectCredentialService } from "../../../src/server/application/project-credentials.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import {
  appCredentialsListTool,
  appLoginRecipeProposeTool,
  appRequestTool,
} from "../../../src/server/data/app-credentials.js";
import { AppLoginSessions } from "../../../src/server/data/app-logins.js";
import { loginRecipeSchema } from "../../../src/shared/schemas/credential.js";
import { DataSourceService } from "../../../src/server/data/data-source-service.js";
import { DataToolService, dataToolName } from "../../../src/server/data/data-tools.js";
import { FixApprovals } from "../../../src/server/data/fix-actions.js";
import type { RunEvent } from "../../../src/server/domain/run/run-events.js";
import { DataSourceStore } from "../../../src/server/persistence/data-source-store.js";
import { Database } from "../../../src/server/persistence/database.js";
import type { AuditEntry } from "../../../src/server/persistence/stores.js";
import { ApprovalBroker } from "../../../src/server/permissions/approval-broker.js";
import { PermissionGate } from "../../../src/server/permissions/permission-gate.js";
import {
  FixedClock,
  NO_API_ADDRESSES,
  NO_SSH_KEYS,
  SequentialIds,
  silentLogger,
} from "../../support/fakes.js";
import { MemoryApprovalStore } from "../../support/memory-approval-store.js";
import { permissionRequest } from "../../support/permissions.js";

const TOKEN = "app-token-5f1c9e";
const APP_REQUEST = dataToolName("app_request");
const PROPOSE = dataToolName("app_login_recipe_propose");
const LOGIN_USER = "admin@shop.test";
const PASSWORD = "hunter2-secret";

/** Personal data the stand-in app returns on `/people`. */
const PEOPLE = { name: "Jane", email: "jane.doe@shop.test", phone: "+91 98765 43210" };

/**
 * A local stand-in for the user's app: records each request and echoes its Authorization header back (or returns
 * personal data on `/people`).
 */
const received: { method: string; url: string; authorization: string | null; body: string }[] = [];
let app: Server;
let origin = "";

/**
 * The stand-in app's login: `POST /v1/auth/login {email,password}` returns `{data:{accessToken}}` (a new token each
 * time) and echoes the body it got, password included; `/v1/*` needs `Bearer <the latest token>` and echoes the
 * password too. `revoked` makes the current token fail once more; `rejectAll` makes every token fail.
 */
const fakeLogin = { logins: 0, valid: null as string | null, rejectAll: false };
const resetLogin = (): void => {
  Object.assign(fakeLogin, { logins: 0, valid: null, rejectAll: false });
  received.length = 0;
};
const loginToken = (n: number): string => `login-token-${String(n)}-a9f3c1`;

const loginApp = (method: string, url: string, authorization: string | null, body: string) => {
  if (method === "POST" && url === "/v1/auth/login") {
    const sent = JSON.parse(body) as { email?: string; password?: string };
    if (sent.email !== LOGIN_USER || sent.password !== PASSWORD) return { status: 401, body: { error: "bad login" } };
    fakeLogin.logins++;
    fakeLogin.valid = loginToken(fakeLogin.logins);
    return { status: 200, body: { data: { accessToken: fakeLogin.valid }, youSent: sent } };
  }
  if (fakeLogin.rejectAll || !fakeLogin.valid || authorization !== `Bearer ${fakeLogin.valid}`)
    return { status: 401, body: { error: "unauthorized", youSent: authorization } };
  return { status: 200, body: { me: LOGIN_USER, youSent: authorization, debugPassword: PASSWORD, path: url } };
};

const readBody = async (request: IncomingMessage): Promise<string> => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
};

beforeAll(async () => {
  app = createServer((request, response) => {
    void readBody(request).then((body) => {
      const authorization = request.headers.authorization ?? null;
      received.push({ method: request.method ?? "", url: request.url ?? "", authorization, body });
      if (request.url?.startsWith("/v1/")) {
        const answer = loginApp(request.method ?? "", request.url, authorization, body);
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer.body));
        return;
      }
      response.writeHead(request.url === "/missing" ? 404 : 200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          request.url === "/people"
            ? { ...PEOPLE, youSent: authorization }
            : { youSent: authorization, path: request.url },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${String((app.address() as AddressInfo).port)}`;
});

afterAll(() => {
  app.close();
});

const setup = async (host?: string, appUrl = "https://staging.shop.example") => {
  const clock = new FixedClock();
  const db = new Database(":memory:");
  const credentials = new ProjectCredentialService(db, new MemorySecretStore(), clock);
  const token = await credentials.add("shop", {
    kind: "apiToken",
    environment: "staging",
    label: "Shop API",
    token: TOKEN,
    ...(host === undefined ? {} : { host }),
  });
  await credentials.add("shop", {
    kind: "login",
    environment: "staging",
    label: "Admin",
    username: LOGIN_USER,
    password: PASSWORD,
  });
  await credentials.add("shop", {
    kind: "apiToken",
    environment: "production",
    label: "Prod",
    token: "prod-tok-91",
  });
  const deployments = {
    get: () => ({ environment: () => ({ urls: [{ url: appUrl }] }) }),
  };
  const approvals = new FixApprovals(clock);
  const audit: AuditEntry[] = [];
  const logins = new AppLoginSessions(clock);
  const tools = new DataToolService(
    [
      appCredentialsListTool(credentials),
      appRequestTool(credentials, deployments, logins),
      appLoginRecipeProposeTool(credentials),
    ],
    new DataSourceService(
      new DataSourceStore(db),
      new MemorySecretStore(),
      { get: () => ({ environment: () => ({}) }) },
      clock,
      NO_SSH_KEYS,
      NO_API_ADDRESSES,
    ),
    approvals,
    { record: (entry) => audit.push(entry) },
  );
  const store = new MemoryApprovalStore();
  const broker = new ApprovalBroker(
    store,
    new EventBus<RunEvent>(silentLogger()),
    new SequentialIds(),
    clock,
    60_000,
  );
  const gate = new PermissionGate(broker, { catalog: tools, approvals }, NO_DENIAL_REPORTS);
  /** Asks the gate, then decides the approval it opened (if any) like the user would. */
  const decide = async (request: ReturnType<typeof permissionRequest>, approve = true) => {
    const decision = gate.decide(request);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pending = store.list({ status: "pending" })[0];
    if (pending) broker.decide(pending.id, approve, "dashboard", null);
    return { decision: await decision, asked: pending ?? null };
  };
  return { tools, gate, decide, audit, id: token.id, credentials, logins, clock };
};

const scope = { runId: "run-1", projectId: "shop", environment: "staging" } as const;
const production = { ...scope, environment: "production" } as const;

describe("app_credentials_list", () => {
  it("lists this environment's credentials without any secret or username", async () => {
    const { tools } = await setup("127.0.0.1");
    const listed = await tools.call("app_credentials_list", {}, scope);
    expect(listed.isError).toBe(false);
    expect(JSON.parse(listed.text)).toEqual([
      {
        id: "staging-admin",
        label: "Admin",
        kind: "login",
        use: "Needs a login recipe: propose one with app_login_recipe_propose.",
      },
      { id: "staging-shop-api", label: "Shop API", kind: "apiToken", host: "127.0.0.1", use: "app_request" },
    ]);
    for (const secret of [TOKEN, "hunter2-secret", "admin@shop.test", "prod-tok-91"])
      expect(listed.text).not.toContain(secret);
  });

  it("lists production's credentials in production, without any secret", async () => {
    const { tools } = await setup();
    const listed = await tools.call("app_credentials_list", {}, production);
    expect(listed.isError).toBe(false);
    expect(JSON.parse(listed.text)).toEqual([
      { id: "production-prod", label: "Prod", kind: "apiToken", use: "app_request" },
    ]);
    for (const secret of [TOKEN, "hunter2-secret", "admin@shop.test", "prod-tok-91"])
      expect(listed.text).not.toContain(secret);
  });
});

describe("app_request", () => {
  it("asks in Manual with the exact request, injects the token server-side and audits it without the value", async () => {
    const { tools, decide, audit, id } = await setup(origin);
    received.length = 0;
    const input = { credential: id, url: `${origin}/api/orders?limit=2` };

    const { decision, asked } = await decide(
      permissionRequest(APP_REQUEST, input, { environment: { kind: "staging" } }),
    );
    expect(asked?.reason).toBe(
      `Call the app with the credential "${id}": GET ${origin}/api/orders?limit=2. Undo: Nothing to undo: it only reads.`,
    );
    expect(decision.behavior).toBe("allow");

    const answer = await tools.call("app_request", input, scope);
    expect(answer.isError).toBe(false);
    expect(received).toEqual([
      { method: "GET", url: "/api/orders?limit=2", authorization: `Bearer ${TOKEN}`, body: "" },
    ]);
    // The app echoed the token: the agent gets it scrubbed.
    expect(answer.text).not.toContain(TOKEN);
    expect(JSON.parse(answer.text)).toEqual({
      status: 200,
      body: { youSent: "Bearer [REDACTED]", path: "/api/orders?limit=2" },
    });
    expect(audit).toEqual([
      {
        actor: "dashboard",
        command: "credential:app_request",
        outcome: "ok",
        payload: {
          runId: "run-1",
          approvalId: asked?.id,
          environment: "staging",
          approved: expect.stringContaining(`"${id}": GET ${origin}`) as unknown,
        },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(TOKEN);

    // One approval, one call.
    expect((await tools.call("app_request", input, scope)).text).toMatch(/wasn't approved/);
  });

  it("allows in Auto without asking, POST included, and returns error statuses as data", async () => {
    const { tools, decide, audit, id } = await setup(origin);
    received.length = 0;
    const post = { credential: id, method: "POST", url: `${origin}/missing`, body: '{"a":1}' };
    const { decision, asked } = await decide(
      permissionRequest(APP_REQUEST, post, { mode: "auto", environment: { kind: "staging" } }),
    );
    expect(decision.behavior).toBe("allow");
    expect(asked).toBeNull();
    const answer = await tools.call("app_request", post, scope);
    expect(JSON.parse(answer.text)).toMatchObject({ status: 404 });
    expect(received[0]).toMatchObject({ method: "POST", body: '{"a":1}' });
    expect(audit[0]).toMatchObject({ actor: "auto", command: "credential:app_request" });
  });

  it("asks in Manual for a write, saying it can't be undone", async () => {
    const { decide, id } = await setup(origin);
    const { asked } = await decide(
      permissionRequest(
        APP_REQUEST,
        { credential: id, method: "DELETE", url: `${origin}/api/orders/1` },
        { environment: { kind: "local" } },
      ),
    );
    expect(asked?.reason).toMatch(/DELETE .*Tracewise can't undo it\.$/);
  });

  describe("in production", () => {
    const PROD_ID = "production-prod";
    const prodRequest = (input: Record<string, unknown>, mode: "manual" | "auto") =>
      permissionRequest(APP_REQUEST, input, { mode, environment: { kind: "production" } });

    it("asks for every call in Manual and Auto, GET included, marked PRODUCTION", async () => {
      // No host on the production token: the environment's app URL (the local stand-in) is where it may go.
      const { decide } = await setup(undefined, origin);
      const get = { credential: PROD_ID, url: `${origin}/api/orders` };
      const post = { credential: PROD_ID, method: "POST", url: `${origin}/api/orders`, body: '{"a":1}' };
      for (const [input, mode] of [
        [get, "manual"],
        [get, "auto"],
        [post, "auto"],
      ] as const) {
        const { decision, asked } = await decide(prodRequest(input, mode));
        expect(asked, `${input.url} ${mode}`).not.toBeNull();
        expect(asked?.reason).toMatch(/^PRODUCTION · Call the app with the credential "production-prod": /);
        expect(decision.behavior).toBe("allow");
      }
      const { asked } = await decide(prodRequest(post, "auto"));
      expect(asked?.reason).toBe(
        `PRODUCTION · Call the app with the credential "${PROD_ID}": POST ${origin}/api/orders with body {"a":1}. ` +
          "Undo: A POST may change data in the app; Tracewise can't undo it.",
      );
    });

    it("sends exactly one call per approval and nothing when denied, audited with the environment", async () => {
      const { tools, decide, audit } = await setup(undefined, origin);
      const input = { credential: PROD_ID, method: "DELETE", url: `${origin}/api/orders/1` };
      received.length = 0;

      const denied = await decide(prodRequest(input, "auto"), false);
      expect(denied.decision.behavior).toBe("deny");
      expect((await tools.call("app_request", input, production)).text).toMatch(/wasn't approved/);
      expect(received).toEqual([]);

      const approved = await decide(prodRequest(input, "auto"));
      const answer = await tools.call("app_request", input, production);
      expect(answer.isError).toBe(false);
      expect((await tools.call("app_request", input, production)).text).toMatch(/wasn't approved/);
      expect(received).toEqual([
        { method: "DELETE", url: "/api/orders/1", authorization: "Bearer prod-tok-91", body: "" },
      ]);
      expect(answer.text).not.toContain("prod-tok-91");
      expect(audit).toEqual([
        {
          actor: "dashboard",
          command: "credential:app_request",
          outcome: "ok",
          payload: {
            runId: "run-1",
            approvalId: approved.asked?.id,
            environment: "production",
            approved: expect.stringMatching(/^PRODUCTION · .*DELETE /) as unknown,
          },
        },
      ]);
      expect(JSON.stringify(audit)).not.toContain("prod-tok-91");
    });

    it("masks personal data in the answer and scrubs the token (staging isn't masked)", async () => {
      const { tools, decide, id } = await setup(origin, origin);
      const prodInput = { credential: PROD_ID, url: `${origin}/people` };
      await decide(prodRequest(prodInput, "manual"));
      const answer = await tools.call("app_request", prodInput, production);
      expect(JSON.parse(answer.text)).toEqual({
        status: 200,
        body: { name: "Jane", email: "[pii]", phone: "[pii]", youSent: "Bearer [REDACTED]" },
      });

      const stagingInput = { credential: id, url: `${origin}/people` };
      await decide(permissionRequest(APP_REQUEST, stagingInput, { environment: { kind: "staging" } }));
      expect(JSON.parse((await tools.call("app_request", stagingInput, scope)).text)).toMatchObject({
        body: PEOPLE,
      });
    });
  });

  it("refuses a host that is neither the credential's nor an app URL, with nothing sent", async () => {
    const { tools, decide, id } = await setup("api.shop.example");
    received.length = 0;
    const input = { credential: id, url: `${origin}/api/orders` };
    await decide(permissionRequest(APP_REQUEST, input, { environment: { kind: "staging" } }));
    const answer = await tools.call("app_request", input, scope);
    expect(answer).toMatchObject({
      isError: true,
      text: expect.stringMatching(/isn't where "Shop API" may go/) as unknown,
    });
    expect(received).toEqual([]);
  });

  it("reaches the credential's bare host and the environment's app URLs", async () => {
    received.length = 0;
    for (const [host, appUrl] of [
      [new URL(origin).host, undefined],
      ["api.shop.example", `${origin}/storefront`],
    ] as const) {
      const { tools, decide, id } = await setup(host, appUrl);
      const input = { credential: id, url: `${origin}/health` };
      await decide(permissionRequest(APP_REQUEST, input, { environment: { kind: "staging" } }));
      expect((await tools.call("app_request", input, scope)).isError).toBe(false);
    }
    expect(received).toHaveLength(2);
  });

  it("only uses this environment's credentials, and a login only with a recipe", async () => {
    const { tools, decide } = await setup(origin);
    received.length = 0;
    for (const [credential, error] of [
      ["production-prod", /^No app credential "production-prod" in the staging environment/],
      ["staging-admin", /"Admin" is a login without a login recipe: .*app_login_recipe_propose/],
    ] as const) {
      const input = { credential, url: `${origin}/x` };
      await decide(permissionRequest(APP_REQUEST, input, { environment: { kind: "staging" } }));
      expect(await tools.call("app_request", input, scope)).toEqual({
        isError: true,
        text: expect.stringMatching(error) as unknown,
      });
    }
    expect(received).toEqual([]);
  });

  it("refuses a body on GET", async () => {
    const { gate, id } = await setup(origin);
    const verdict = await gate.verdict(
      permissionRequest(
        APP_REQUEST,
        { credential: id, url: `${origin}/x`, body: "{}" },
        { environment: { kind: "staging" } },
      ),
    );
    expect(verdict.kind).toBe("deny");
  });

  it("is never pre-approved", async () => {
    const { tools } = await setup();
    expect(tools.readOnlyNames()).toEqual(["app_credentials_list"]);
  });
});

const RECIPE = { path: "/v1/auth/login", tokenPath: "data.accessToken" } as const;
const ADMIN = "staging-admin";

describe("app_login_recipe_propose", () => {
  it("asks in every environment and mode with the recipe shown plainly, and saves it only on a yes", async () => {
    const { tools, decide, audit, credentials } = await setup(origin, origin);
    const input = { credential: ADMIN, recipe: RECIPE };
    for (const kind of ["local", "staging", "production"] as const) {
      for (const mode of ["manual", "auto"] as const) {
        const { asked } = await decide(permissionRequest(PROPOSE, input, { mode, environment: { kind } }), false);
        expect(asked?.reason, `${kind} ${mode}`).toBe(
          `Save this login recipe for "${ADMIN}"? POST /v1/auth/login with JSON {"email": <username>, ` +
            '"password": <password>}; token from data.accessToken, sent as header Authorization: Bearer <token>; ' +
            "reused until the app answers 401.",
        );
      }
    }

    // Denied: nothing saved, and the call doesn't run.
    expect((await tools.call("app_login_recipe_propose", input, scope)).text).toMatch(/Not confirmed/);
    expect(credentials.list("shop").find((c) => c.id === ADMIN)?.login).toBeUndefined();
    expect(audit).toEqual([]);

    const { decision, asked } = await decide(permissionRequest(PROPOSE, input, { mode: "auto" }));
    expect(decision.behavior).toBe("allow");
    const saved = await tools.call("app_login_recipe_propose", input, scope);
    expect(saved).toEqual({ isError: false, text: expect.stringMatching(/^Saved\./) as unknown });
    expect(credentials.list("shop").find((c) => c.id === ADMIN)?.login).toEqual({
      method: "POST",
      path: "/v1/auth/login",
      usernameField: "email",
      passwordField: "password",
      tokenPath: "data.accessToken",
      sendAs: { in: "header", name: "Authorization", prefix: "Bearer" },
    });
    expect(audit).toEqual([
      {
        actor: "dashboard",
        command: "confirm:app_login_recipe_propose",
        outcome: "ok",
        payload: {
          runId: "run-1",
          approvalId: asked?.id,
          confirmed: expect.stringContaining("POST /v1/auth/login") as unknown,
          result: saved.text,
        },
      },
    ]);
    const listed = await tools.call("app_credentials_list", {}, scope);
    expect(JSON.parse(listed.text)).toContainEqual({ id: ADMIN, label: "Admin", kind: "login", use: "app_request" });
  });

  it("only saves a recipe for a login of this environment", async () => {
    const { tools, decide } = await setup(origin, origin);
    for (const credential of ["staging-shop-api", "production-prod"]) {
      const input = { credential, recipe: RECIPE };
      await decide(permissionRequest(PROPOSE, input));
      expect((await tools.call("app_login_recipe_propose", input, scope)).text).toMatch(/No login credential/);
    }
  });

  it("rejects a malformed recipe at the gate and the tool", async () => {
    const { tools, gate } = await setup(origin, origin);
    for (const recipe of [
      { ...RECIPE, path: "https://evil.example/login" },
      { ...RECIPE, path: "//evil.example/login" },
      { ...RECIPE, path: "/v1/../admin/login" },
      { ...RECIPE, path: "/v1/%2e%2e/login" },
      { ...RECIPE, path: "/login?next=x" },
      { ...RECIPE, method: "GET" },
      { ...RECIPE, tokenPath: "data..accessToken" },
      { ...RECIPE, tokenPath: "__proto__.polluted" },
      { ...RECIPE, tokenPath: "data[0]" },
      { ...RECIPE, usernameField: "pass word" },
      { ...RECIPE, usernameField: "password" },
      { ...RECIPE, sendAs: { in: "cookie", name: "sid" } },
      { ...RECIPE, lifetimeSeconds: 0 },
      { ...RECIPE, password: "hunter2" },
      { path: "/v1/auth/login" },
    ]) {
      const input = { credential: ADMIN, recipe };
      expect((await gate.verdict(permissionRequest(PROPOSE, input))).kind, JSON.stringify(recipe)).toBe("deny");
      expect((await tools.call("app_login_recipe_propose", input, scope)).text).toMatch(/^Invalid arguments/);
    }
  });
});

describe("app_request with a login", () => {
  /** A setup whose Admin login has the recipe, and a helper that approves then calls `app_request` once. */
  const withRecipe = async (recipe: Record<string, unknown> = RECIPE) => {
    const context = await setup(origin, origin);
    context.credentials.saveLoginRecipe("shop", ADMIN, loginRecipeSchema.parse(recipe));
    resetLogin();
    const call = async (path: string, runScope: typeof scope = scope) => {
      const input = { credential: ADMIN, url: `${origin}${path}` };
      await context.decide(permissionRequest(APP_REQUEST, input, { environment: { kind: "staging" } }));
      return context.tools.call("app_request", input, runScope);
    };
    return { ...context, call };
  };
  const SECRETS = [PASSWORD, loginToken(1), loginToken(2), loginToken(3)];

  it("logs in server-side, injects the token and scrubs the password and token the app echoes", async () => {
    const { call, audit } = await withRecipe();
    const answer = await call("/v1/me");
    expect(answer.isError).toBe(false);
    expect(JSON.parse(answer.text)).toEqual({
      status: 200,
      body: { me: LOGIN_USER, youSent: "Bearer [REDACTED]", debugPassword: "[REDACTED]", path: "/v1/me" },
    });
    expect(received).toEqual([
      {
        method: "POST",
        url: "/v1/auth/login",
        authorization: null,
        body: JSON.stringify({ email: LOGIN_USER, password: PASSWORD }),
      },
      { method: "GET", url: "/v1/me", authorization: `Bearer ${loginToken(1)}`, body: "" },
    ]);
    for (const secret of SECRETS) {
      expect(answer.text).not.toContain(secret);
      expect(JSON.stringify(audit)).not.toContain(secret);
    }
    expect(audit[0]).toMatchObject({ command: "credential:app_request", outcome: "ok" });
  });

  it("reuses the token across calls, and shares one login between calls made at once", async () => {
    const { call } = await withRecipe();
    await Promise.all([call("/v1/a"), call("/v1/b")]);
    expect((await call("/v1/c")).isError).toBe(false);
    expect(fakeLogin.logins).toBe(1);
    expect(received.filter((r) => r.url !== "/v1/auth/login").map((r) => r.authorization)).toEqual([
      `Bearer ${loginToken(1)}`,
      `Bearer ${loginToken(1)}`,
      `Bearer ${loginToken(1)}`,
    ]);
  });

  it("on a 401 logs in again once and retries once", async () => {
    const { call } = await withRecipe();
    await call("/v1/me");
    fakeLogin.valid = "revoked";
    const answer = await call("/v1/me");
    expect(JSON.parse(answer.text)).toMatchObject({ status: 200 });
    expect(fakeLogin.logins).toBe(2);
    expect(received.map((r) => r.url)).toEqual(["/v1/auth/login", "/v1/me", "/v1/me", "/v1/auth/login", "/v1/me"]);
  });

  it("returns a persistent 401 after one retry, without looping", async () => {
    const { call } = await withRecipe();
    fakeLogin.rejectAll = true;
    const answer = await call("/v1/me");
    expect(answer.isError).toBe(false);
    expect(JSON.parse(answer.text)).toEqual({
      status: 401,
      body: { error: "unauthorized", youSent: "Bearer [REDACTED]" },
    });
    expect(fakeLogin.logins).toBe(2);
    expect(received.map((r) => r.url)).toEqual(["/v1/auth/login", "/v1/me", "/v1/auth/login", "/v1/me"]);
  });

  it("logs in again once the recipe's lifetime is over, and for a new run", async () => {
    const { call, clock, logins } = await withRecipe({ ...RECIPE, lifetimeSeconds: 60 });
    await call("/v1/me");
    clock.advance(59_000);
    await call("/v1/me");
    expect(fakeLogin.logins).toBe(1);
    clock.advance(2_000);
    await call("/v1/me");
    expect(fakeLogin.logins).toBe(2);
    logins.releaseRun("run-1");
    await call("/v1/me");
    expect(fakeLogin.logins).toBe(3);
  });

  it("says clearly why a login fails, never with the password", async () => {
    const wrongPath = await withRecipe({ ...RECIPE, path: "/v1/auth/signin" });
    const notFound = await wrongPath.call("/v1/me");
    expect(notFound).toEqual({
      isError: true,
      text:
        'Logging in as "Admin" failed: POST /v1/auth/signin answered HTTP 401. Check the recipe\'s path and field ' +
        "names in the app's code, or ask the user to check the saved password. Only one-request logins work (no " +
        "MFA, OTP, captcha or SSO).",
    });
    const wrongToken = await withRecipe({ ...RECIPE, tokenPath: "data.token" });
    const noToken = await wrongToken.call("/v1/me");
    expect(noToken.isError).toBe(true);
    expect(noToken.text).toMatch(/no token at data\.token \(top-level fields: data, youSent\)\. .*no MFA, OTP/);
    for (const text of [notFound.text, noToken.text]) for (const secret of SECRETS) expect(text).not.toContain(secret);
    // A failed login isn't cached and no app call went out.
    expect(received.filter((r) => r.url === "/v1/me")).toEqual([]);
  });

  it("follows the permission verdicts: production always asks, local and staging follow the mode", async () => {
    const { decide } = await setup(origin, origin);
    const input = { credential: ADMIN, url: `${origin}/v1/me` };
    for (const [kind, mode, asks] of [
      ["local", "manual", true],
      ["local", "auto", false],
      ["staging", "manual", true],
      ["staging", "auto", false],
      ["production", "manual", true],
      ["production", "auto", true],
    ] as const) {
      const { decision, asked } = await decide(permissionRequest(APP_REQUEST, input, { mode, environment: { kind } }));
      expect(decision.behavior).toBe("allow");
      expect(asked !== null, `${kind} ${mode}`).toBe(asks);
    }
  });
});

describe("AppLoginSessions", () => {
  it("runs one login for callers at once, replaces a refused token once, and drops a failed login", async () => {
    const sessions = new AppLoginSessions(new FixedClock());
    let count = 0;
    const logIn = async (): Promise<{ token: string; lifetimeSeconds: null }> => {
      count++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { token: `t${String(count)}`, lifetimeSeconds: null };
    };
    expect(await Promise.all([sessions.token("r", "c", logIn), sessions.token("r", "c", logIn)])).toEqual([
      "t1",
      "t1",
    ]);
    // Two calls refused with t1 at once: one new login, both get t2.
    expect(
      await Promise.all([sessions.token("r", "c", logIn, "t1"), sessions.token("r", "c", logIn, "t1")]),
    ).toEqual(["t2", "t2"]);
    expect(count).toBe(2);
    // Another run never shares a token.
    expect(await sessions.token("other", "c", logIn)).toBe("t3");

    const failing = (): Promise<never> => Promise.reject(new Error("bad login"));
    await expect(sessions.token("r", "x", failing)).rejects.toThrow("bad login");
    expect(await sessions.token("r", "x", logIn)).toBe("t4");
  });
});
