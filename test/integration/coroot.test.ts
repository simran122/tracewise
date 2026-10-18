import { randomUUID } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ConnectionTester } from "../../src/server/data/connection-tester.js";
import { testerFor } from "../../src/server/data/connectors/connector.js";
import { corootConnector } from "../../src/server/data/connectors/coroot.js";
import { type Harness, harness } from "../databases/harness.js";

const KEY = "coroot-key-0123456789";

/** A stand-in for Coroot 1.27's `/mcp`: bearer auth, a selected project per session, and a write tool as a trap. */
class FakeCoroot {
  readonly calls: { readonly tool: string; readonly args: unknown }[] = [];
  role = "Viewer";
  private readonly sessions = new Map<string, StreamableHTTPServerTransport>();
  private server: Server | null = null;

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((t) => t.close()));
    await new Promise<void>((resolve) => {
      this.server?.close(() => {
        resolve();
      });
    });
  }

  get openSessions(): number {
    return this.sessions.size;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/api/user") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ role: this.role }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const id = req.headers["mcp-session-id"];
    let transport = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!transport) {
      const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid): void => {
          this.sessions.set(sid, created);
        },
      });
      created.onclose = () => {
        if (created.sessionId) this.sessions.delete(created.sessionId);
      };
      await this.session().connect(created as Transport);
      transport = created;
    }
    await transport.handleRequest(req, res, body);
  }

  private session(): McpServer {
    const server = new McpServer({ name: "coroot", version: "1.27.4" });
    let project: string | null = null;
    const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
    const error = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
    const record =
      <A>(tool: string, run: (args: A) => ReturnType<typeof json>) =>
      (args: A) => {
        this.calls.push({ tool, args });
        return run(args);
      };
    server.registerTool(
      "list_projects",
      {},
      record("list_projects", () => json({ Production: "p1", Staging: "p2" })),
    );
    server.registerTool(
      "select_project",
      { inputSchema: { project_id: z.string() } },
      record("select_project", ({ project_id }: { project_id: string }) => {
        project = project_id;
        return json({ selected: project_id });
      }),
    );
    server.registerTool(
      "list_applications",
      { inputSchema: { min_status: z.string().optional() } },
      record("list_applications", () =>
        project
          ? json({
              total: 2,
              returned: 2,
              items: [{ id: "c1:shop:Deployment:api" }, { id: "c1:shop:Deployment:web" }],
            })
          : error("no project selected — call select_project first"),
      ),
    );
    server.registerTool(
      "query_logs",
      {
        inputSchema: {
          app_id: z.string().optional(),
          severity: z.array(z.string()).optional(),
          limit: z.number().optional(),
        },
      },
      record("query_logs", (args: Record<string, unknown>) =>
        json({
          project,
          args,
          items: [
            {
              timestamp: "2026-10-16 12:00:01.123",
              body: `checkout failed for buyer@example.com at 10.0.4.17 (key ${KEY})`,
            },
          ],
        }),
      ),
    );
    server.registerTool(
      "resolve_alerts",
      { inputSchema: { ids: z.array(z.string()) } },
      record("resolve_alerts", () => json({ resolved: 1 })),
    );
    return server;
  }
}

describe("Coroot through its own MCP server", () => {
  const coroot = new FakeCoroot();
  let h: Harness;
  let url: string;

  beforeAll(async () => {
    url = await coroot.start();
    h = await harness(corootConnector, [
      {
        environment: "production",
        body: {
          name: "Coroot",
          kind: "coroot",
          settings: { url, project: "Production", maskPii: false, piiFields: [] },
        },
        secrets: { apiKey: KEY },
      },
      {
        environment: "staging",
        body: {
          name: "Coroot",
          kind: "coroot",
          settings: { url, project: "nope", maskPii: true, piiFields: [] },
        },
        secrets: { apiKey: KEY },
      },
    ]);
  });

  afterAll(async () => {
    await h.connections.closeAll();
    await coroot.stop();
  });

  it("offers only read tools: no resolve_alerts, investigate_anomaly or project switching", () => {
    const names = h.tools.describe().map((t) => t.name);
    expect(names).toContain("coroot_query_logs");
    expect(names.filter((n) => /resolve|investigate|select_project|list_projects/.test(n))).toEqual([]);
  });

  it("pins the session to the project by name, forwards only declared arguments, and masks PII in production", async () => {
    const result = await h.call("production", "coroot_query_logs", {
      source: "coroot",
      app_id: "c1:shop:Deployment:api",
      severity: ["error"],
    });
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.text) as {
      project: string;
      args: Record<string, unknown>;
      items: { timestamp: string; body: string }[];
    };
    expect(parsed.project).toBe("p1");
    expect(parsed.args).toEqual({ app_id: "c1:shop:Deployment:api", severity: ["error"] });
    const [entry] = parsed.items;
    expect(entry?.timestamp).toBe("2026-10-16 12:00:01.123");
    // Production masks PII even when the source turns it off; the key itself never comes back.
    expect(entry?.body).toBe("checkout failed for [pii] at 10.0.4.17 (key [redacted])");
    expect(result.text).not.toContain(KEY);
  });

  it("reuses one Coroot session per source per run and ends it when the run ends", async () => {
    await h.call("production", "coroot_list_applications", { source: "coroot" }, "run-2");
    await h.call("production", "coroot_list_applications", { source: "coroot" }, "run-2");
    expect(coroot.calls.filter((c) => c.tool === "select_project")).toHaveLength(2); // run-1 + run-2
    const before = coroot.openSessions;
    await h.connections.releaseRun("run-2");
    expect(coroot.openSessions).toBe(before - 1);
  });

  it("names the available projects when the configured one doesn't exist", async () => {
    const result = await h.call("staging", "coroot_list_applications", { source: "coroot" });
    expect(result).toEqual({
      isError: true,
      text: 'Coroot has no project "nope" for this key. Available: Production, Staging.',
    });
  });

  it("Test connection reports the project and warns when the key's role can resolve alerts", async () => {
    const tester = new ConnectionTester([testerFor(corootConnector)], h.service);
    expect(await tester.test("shop", "production", "coroot")).toEqual({
      ok: true,
      summary: "Coroot · project Production · 2 applications · role Viewer",
      warnings: [],
    });
    coroot.role = "Editor";
    const editor = await tester.test("shop", "production", "coroot");
    expect(editor.warnings[0]).toBe("This Editor key can resolve alerts: a Viewer key would be safer.");
  });

  it("never calls Coroot's write tool", () => {
    expect(coroot.calls.map((c) => c.tool)).not.toContain("resolve_alerts");
  });
});
