import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProjectCredentialService } from "../../../src/server/application/project-credentials.js";
import { EventBus } from "../../../src/server/core/event-bus.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { appCredentialsListTool, appRequestTool } from "../../../src/server/data/app-credentials.js";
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

/** Personal data the stand-in app returns on `/people`. */
const PEOPLE = { name: "Jane", email: "jane.doe@shop.test", phone: "+91 98765 43210" };

/**
 * A local stand-in for the user's app: records each request and echoes its Authorization header back (or returns
 * personal data on `/people`).
 */
const received: { method: string; url: string; authorization: string | null; body: string }[] = [];
let app: Server;
let origin = "";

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
    username: "admin@shop.test",
    password: "hunter2-secret",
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
  const tools = new DataToolService(
    [appCredentialsListTool(credentials), appRequestTool(credentials, deployments)],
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
  const gate = new PermissionGate(broker, { catalog: tools, approvals });
  /** Asks the gate, then decides the approval it opened (if any) like the user would. */
  const decide = async (request: ReturnType<typeof permissionRequest>, approve = true) => {
    const decision = gate.decide(request);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pending = store.list({ status: "pending" })[0];
    if (pending) broker.decide(pending.id, approve, "dashboard", null);
    return { decision: await decision, asked: pending ?? null };
  };
  return { tools, gate, decide, audit, id: token.id };
};

const scope = { runId: "run-1", projectId: "shop", environment: "staging" } as const;
const production = { ...scope, environment: "production" } as const;

describe("app_credentials_list", () => {
  it("lists this environment's credentials without any secret or username", async () => {
    const { tools } = await setup("127.0.0.1");
    const listed = await tools.call("app_credentials_list", {}, scope);
    expect(listed.isError).toBe(false);
    expect(JSON.parse(listed.text)).toEqual([
      { id: "staging-admin", label: "Admin", kind: "login", use: expect.stringMatching(/log in/) as unknown },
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
      `Call the app with the API token "${id}": GET ${origin}/api/orders?limit=2. Undo: Nothing to undo: it only reads.`,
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
        expect(asked?.reason).toMatch(/^PRODUCTION · Call the app with the API token "production-prod": /);
        expect(decision.behavior).toBe("allow");
      }
      const { asked } = await decide(prodRequest(post, "auto"));
      expect(asked?.reason).toBe(
        `PRODUCTION · Call the app with the API token "${PROD_ID}": POST ${origin}/api/orders with body {"a":1}. ` +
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

  it("only uses API tokens of this environment", async () => {
    const { tools, decide } = await setup(origin);
    for (const credential of ["staging-admin", "production-prod"]) {
      const input = { credential, url: `${origin}/x` };
      await decide(permissionRequest(APP_REQUEST, input, { environment: { kind: "staging" } }));
      expect((await tools.call("app_request", input, scope)).text).toMatch(/No API token/);
    }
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
