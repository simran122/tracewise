import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionTester } from "../../src/server/data/connection-tester.js";
import { ApiDocsStore } from "../../src/server/data/api-docs.js";
import { apiConnector } from "../../src/server/data/connectors/api.js";
import { Database } from "../../src/server/persistence/database.js";
import { testerFor } from "../../src/server/data/connectors/connector.js";
import { DataToolService, dataSourcesListTool, dataToolName } from "../../src/server/data/data-tools.js";
import { FixApprovals } from "../../src/server/data/fix-actions.js";
import { FixedClock } from "../support/fakes.js";
import type { ApiSettings } from "../../src/shared/schemas/data-source.js";
import { type Harness, harness } from "../databases/harness.js";

const KEY = "tok-0123456789abcdef";

/** A stand-in DSP API: key in the query, JSON answers, a redirect and an error as traps. */
class FakeApi {
  readonly requests: { readonly method: string; readonly url: string }[] = [];
  private server: Server | null = null;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server?.close(() => {
        resolve();
      });
    });
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    this.requests.push({ method: req.method ?? "", url: req.url ?? "" });
    const url = new URL(req.url ?? "/", "http://x");
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    if (url.searchParams.get("access_token") !== KEY) {
      json(401, { error: { message: "Invalid token" } });
      return;
    }
    if (url.pathname === "/v1/me") {
      json(200, { id: "42", name: "Reporting user" });
      return;
    }
    if (url.pathname === "/v1/act_1/insights") {
      json(200, {
        data: [{ campaign_id: "c1", spend: "12.50", impressions: "1000", owner: "buyer@example.com" }],
        echo: `token was ${KEY}`,
      });
      return;
    }
    if (url.pathname === "/v1/moved") {
      res.writeHead(302, { location: "https://evil.example/steal" }).end();
      return;
    }
    json(400, { error: { message: "Unsupported get request" } });
  }
}

/** A provider Tracewise doesn't know: the agent finds its address in the docs and you confirm it. */
const SETTINGS: ApiSettings = { provider: "Acme DSP", maskPii: true, piiFields: [] };
const KEY_AS = { in: "query", name: "access_token" } as const;

describe("HTTP API source: GET only, key kept by Tracewise", () => {
  const api = new FakeApi();
  const docs = new ApiDocsStore(new Database(":memory:"), new FixedClock());
  let h: Harness;
  let base: string;

  beforeAll(async () => {
    base = await api.start();
    h = await harness(
      apiConnector(docs),
      [
        {
          environment: "project",
          body: { name: "Acme DSP", kind: "api", settings: SETTINGS },
          secrets: { apiKey: KEY },
        },
      ],
      undefined,
      docs,
    );
  });

  afterAll(async () => {
    await h.connections.closeAll();
    await api.stop();
  });

  /** The agent proposes the address; the test confirms it like you would in the chat. */
  const confirmAddress = async (address: string) => {
    const args = { source: "acme-dsp", address, docs_url: "https://docs.acme.example/api" };
    h.fixApprovals.grant("run-1", dataToolName("api_set_address"), args, {
      approvalId: "a1",
      via: "dashboard",
    });
    return h.call("production", "api_set_address", args);
  };

  it("belongs to the whole project: every environment's runs can use it, and it can't be added to one", () => {
    for (const environment of ["dev", "staging", "production"] as const) {
      expect(h.service.forEnvironment("shop", environment).map((s) => s.id)).toEqual(["acme-dsp"]);
    }
    expect(() =>
      h.service.create("shop", "staging", { name: "Acme 2", kind: "api", settings: SETTINGS }),
    ).toThrow("HTTP API sources belong to the whole project, not one environment.");
    expect(() =>
      h.service.create("shop", "project", {
        name: "Orders",
        kind: "postgres",
        settings: { maskPii: true, piiFields: [] },
      }),
    ).toThrow("PostgreSQL sources belong to an environment.");
  });

  it("lists the API for agents with its provider and where to start, never an address", async () => {
    const list = new DataToolService([dataSourcesListTool], h.service, new FixApprovals(new FixedClock()), {
      record: () => undefined,
    });
    const result = await list.call(
      "data_sources_list",
      {},
      { runId: "r", projectId: "shop", environment: "dev" },
    );
    expect(JSON.parse(result.text)).toEqual([
      expect.objectContaining({
        name: "acme-dsp",
        kind: "HTTP API",
        label: "Acme DSP",
        provider: "Acme DSP",
      }),
    ]);
    expect(result.text).toContain("api_set_address");
    expect(result.text).not.toContain("127.0.0.1");
  });

  it("offers agents GET, saved docs and an address you confirm; no key argument", () => {
    const names = h.tools.describe().map((t) => t.name);
    expect(names).toEqual(["api_docs", "api_set_address", "api_docs_save", "api_get"]);
    expect(h.tools.readOnlyNames()).not.toContain("api_set_address");
    expect(JSON.stringify(h.tools.describe())).not.toMatch(/apiKey/);
  });

  it("sends nothing until you confirm an address the agent found", async () => {
    expect(h.service.list("shop")[0]?.apiAddress).toBeNull();
    const result = await h.call("dev", "api_get", { source: "acme-dsp", path: "/me", key_as: KEY_AS });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("api_set_address");
    const tester = new ConnectionTester([testerFor(apiConnector(docs))], h.service);
    expect((await tester.test("shop", "project", "acme-dsp")).summary).toMatch(/^No address yet/);

    const unconfirmed = await h.call("production", "api_set_address", {
      source: "acme-dsp",
      address: base,
      docs_url: "https://docs.acme.example/api",
    });
    expect(unconfirmed).toMatchObject({ isError: true, text: expect.stringMatching(/confirm/) as unknown });
    expect(api.requests).toHaveLength(0);
  });

  it("refuses an address that isn't https (or this machine)", async () => {
    const result = await h.call("production", "api_set_address", {
      source: "acme-dsp",
      address: "http://evil.example/api",
      docs_url: "https://docs.acme.example/api",
    });
    expect(result.isError).toBe(true);
  });

  it("uses the address once you confirm it: JSON back, personal data masked, the key never shown", async () => {
    expect((await confirmAddress(base)).isError).toBe(false);
    expect(h.service.list("shop")[0]?.apiAddress).toBe(base);
    const result = await h.call("dev", "api_get", {
      source: "acme-dsp",
      path: "/act_1/insights",
      query: { fields: "spend,impressions" },
      key_as: KEY_AS,
    });
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.text) as { status: number; body: { data: Record<string, string>[] } };
    expect(parsed.body.data[0]).toMatchObject({ campaign_id: "c1", spend: "12.50", owner: "[pii]" });
    expect(result.text).not.toContain(KEY);
    expect(api.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("asks for key_as when the API is new, before anything is sent", async () => {
    const before = api.requests.length;
    const result = await h.call("dev", "api_get", { source: "acme-dsp", path: "/me" });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("key_as") as unknown });
    expect(api.requests).toHaveLength(before);
  });

  it("doesn't follow redirects, so the key never reaches another host", async () => {
    const result = await h.call("dev", "api_get", { source: "acme-dsp", path: "/moved", key_as: KEY_AS });
    expect(result).toEqual({
      isError: true,
      text: "The API redirected (HTTP 302); redirects aren't followed.",
    });
  });

  it("passes the API's own error back, without the key", async () => {
    const result = await h.call("dev", "api_get", { source: "acme-dsp", path: "/nope", key_as: KEY_AS });
    expect(result.text).toBe('The API answered HTTP 400: {"error":{"message":"Unsupported get request"}}');
  });

  it("refuses a method override before anything is sent", async () => {
    const before = api.requests.length;
    const result = await h.call("dev", "api_get", {
      source: "acme-dsp",
      path: "/me",
      query: { method: "delete" },
      key_as: KEY_AS,
    });
    expect(result.isError).toBe(true);
    expect(api.requests).toHaveLength(before);
  });

  it("Test connection checks the confirmed address answers", async () => {
    const tester = new ConnectionTester([testerFor(apiConnector(docs))], h.service);
    expect(await tester.test("shop", "project", "acme-dsp")).toEqual({
      ok: true,
      summary: "Acme DSP · 127.0.0.1 · answered HTTP 401",
      warnings: [],
    });
  });

  it("keeps what an agent learned, so later runs (any project) skip the docs", async () => {
    const before = JSON.parse((await h.call("dev", "api_docs", { source: "acme-dsp" })).text) as Record<
      string,
      unknown
    >;
    expect(before).toMatchObject({ address: base, notes: null });

    const saved = await h.call("dev", "api_docs_save", {
      source: "acme-dsp",
      notes: "Insights: GET /act_{id}/insights?fields=spend,impressions&date_preset=yesterday",
      key_as: KEY_AS,
    });
    expect(saved.isError).toBe(false);
    expect((await h.call("dev", "api_get", { source: "acme-dsp", path: "/me" }, "run-3")).isError).toBe(
      false,
    );

    const other = await harness(apiConnector(docs), [
      {
        environment: "project",
        body: { name: "acme dsp", kind: "api", settings: { ...SETTINGS, provider: "acme dsp" } },
        secrets: { apiKey: KEY },
      },
    ]);
    const read = JSON.parse((await other.call("staging", "api_docs", { source: "acme-dsp" })).text) as Record<
      string,
      unknown
    >;
    expect(read).toMatchObject({
      address: base,
      notes: "Insights: GET /act_{id}/insights?fields=spend,impressions&date_preset=yesterday",
      keyAs: KEY_AS,
    });
    expect((await other.call("staging", "api_get", { source: "acme-dsp", path: "/me" })).isError).toBe(false);
    await other.connections.closeAll();
  });

  it("never stores the key in the notes", async () => {
    const result = await h.call("dev", "api_docs_save", { source: "acme-dsp", notes: `use token ${KEY}` });
    expect(result.isError).toBe(true);
    expect((await h.call("dev", "api_docs", { source: "acme-dsp" })).text).not.toContain("use token");
  });
});
