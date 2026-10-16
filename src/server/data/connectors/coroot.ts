import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { APP_NAME } from "../../../shared/constants.js";
import type { OpenConnection } from "../run-connections.js";
import { sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector, SourceToolSpec } from "./connector.js";

/**
 * Coroot's own MCP server (`/mcp`, Coroot 1.20.2+), reached by the Tracewise server with a service account's API key
 * from the Keychain. Agents get only the read tools below; `resolve_alerts`, `investigate_anomaly` and project
 * switching are never exposed, and a Viewer key makes Coroot itself refuse writes too.
 */
const READ_TOOLS = [
  "list_applications",
  "get_application_status",
  "list_alerts",
  "list_incidents",
  "get_incident_details",
  "list_nodes",
  "get_node_details",
  "traces_summary",
  "traces_errors",
  "traces_outliers",
  "get_trace",
  "list_metric_names",
  "query_metrics",
  "query_logs",
] as const;
type CorootReadTool = (typeof READ_TOOLS)[number];

const CALL_TIMEOUT_MS = 30_000;
const ROLE_TIMEOUT_MS = 10_000;

/** One MCP session pinned to the source's Coroot project. */
interface CorootSession {
  readonly project: { readonly id: string; readonly name: string };
  call(tool: CorootReadTool, args: Record<string, unknown>): Promise<unknown>;
  /** The key's Coroot role (from `/api/user`), or null when Coroot doesn't say. */
  role(): Promise<string | null>;
}

const toolResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});

/** Coroot answers with JSON text; parsed so PII masking sees fields, raw text otherwise. */
const parseText = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

const appId = z
  .string()
  .min(1)
  .max(300)
  .describe("Full 4-part application id from coroot_list_applications ('cluster_id:namespace:Kind:name')");
const time = (what: string): z.ZodOptional<z.ZodString> =>
  z.string().min(1).max(40).optional().describe(`${what}: epoch ms or relative like 'now-1h'`);
const range = { from: time("Start time (default: last hour)"), to: time("End time (default: now)") };
const service = z.string().min(1).max(200).optional().describe("Filter to one service.name");
const span = z.string().min(1).max(300).optional().describe("Filter to one span name, e.g. 'GET /cart'");
const limit = (max: number, fallback: number): z.ZodOptional<z.ZodNumber> =>
  z.number().int().min(1).max(max).optional().describe(`Max items (default ${fallback}, ≤ ${max})`);

/** A Coroot tool forwarded as `coroot_<name>`: only the declared arguments are sent, never `source`. */
const forward = (
  tool: CorootReadTool,
  description: string,
  shape: z.ZodRawShape,
): SourceToolSpec<CorootSession> => {
  const input = z.object(shape);
  return sourceTool<CorootSession>({
    name: `coroot_${tool}`,
    description,
    input,
    run: (session, args) =>
      session.call(
        tool,
        Object.fromEntries(
          Object.keys(input.shape).flatMap((k) => (args[k] === undefined ? [] : [[k, args[k]]])),
        ),
      ),
  });
};

const TOOLS: readonly SourceToolSpec<CorootSession>[] = [
  forward(
    "list_applications",
    "Applications in the Coroot project, unhealthy first: status and failing inspections (CPU, Memory, SLO, Logs, …). Start here.",
    {
      namespace: z.string().min(1).max(200).optional().describe("Filter to one namespace"),
      search: z.string().min(1).max(200).optional().describe("Substring of the application id"),
      min_status: z.enum(["warning", "critical"]).optional().describe("Only apps with issues"),
    },
  ),
  forward(
    "get_application_status",
    "Health of one application: per-inspection status, failing checks, upstream dependencies (latency, connectivity) and clients, log patterns.",
    { app_id: appId },
  ),
  forward("list_alerts", "Alerts in the project (firing by default).", {
    state: z.enum(["firing", "resolved", "any"]).optional(),
    app_id: appId.optional(),
    limit: limit(200, 100),
  }),
  forward("list_incidents", "SLO incidents: severity, opened/resolved time, burn rates, impact.", {
    state: z.enum(["open", "resolved", "any"]).optional(),
    app_id: appId.optional(),
    hours: z
      .number()
      .int()
      .min(0)
      .max(24 * 30)
      .optional()
      .describe("Look-back window in hours"),
    limit: limit(100, 50),
  }),
  forward(
    "get_incident_details",
    "One incident in full: Coroot's RCA (root cause, fixes) and how the failure spread across applications.",
    { key: z.string().min(1).max(200).describe("Incident key from coroot_list_incidents") },
  ),
  forward("list_nodes", "Hosts/VMs: status, OS, CPU/memory use, network. Problem nodes first.", {
    search: z.string().min(1).max(200).optional().describe("Substring of the node name"),
  }),
  forward("get_node_details", "One node's audit report (CPU, memory, disk, network checks).", {
    node_id: z
      .string()
      .min(1)
      .max(300)
      .describe("Node id from coroot_list_nodes ('cluster_id:name'), as returned"),
  }),
  forward("traces_summary", "Per-endpoint traces: requests/sec, error rate, p50/p95/p99 latency.", {
    service,
    span,
    ...range,
  }),
  forward("traces_errors", "Top trace error reasons by endpoint, with a sample trace_id and message each.", {
    service,
    span,
    ...range,
  }),
  forward("traces_outliers", "Where time goes in slow traces versus the rest (explains a high p99).", {
    service,
    span,
    dur_from: z.string().min(1).max(20).optional().describe("Slow band from, e.g. '500ms' (default 1s)"),
    dur_to: z.string().min(1).max(20).optional().describe("Slow band to, e.g. '5s' (default inf)"),
    ...range,
  }),
  forward("get_trace", "One trace's full span tree with attributes and events.", {
    trace_id: z.string().min(1).max(100).describe("Trace id, e.g. from coroot_traces_errors"),
    ...range,
  }),
  forward("list_metric_names", "Metric names in the project, to find what coroot_query_metrics can read.", {
    match: z.string().min(1).max(200).optional().describe("Regex on the metric name, e.g. 'redis.*'"),
    limit: limit(1000, 500),
  }),
  forward("query_metrics", "PromQL range query: series with labels and last/min/max/avg values.", {
    query: z
      .string()
      .min(1)
      .max(2000)
      .describe("PromQL, e.g. 'rate(container_net_tcp_active_connections[1m])'"),
    ...range,
    step_seconds: z.number().int().min(1).max(86_400).optional(),
    limit: limit(100, 100),
  }),
  forward(
    "query_logs",
    "Log entries, newest first, for one application or the whole project. Filter by time, severity, text or pattern.",
    {
      app_id: appId.optional(),
      ...range,
      limit: limit(200, 100),
      max_body_length: z
        .number()
        .int()
        .min(50)
        .max(2000)
        .optional()
        .describe("Cut longer log lines (default 1000)"),
      severity: z
        .array(z.enum(["unknown", "trace", "debug", "info", "warning", "error", "fatal"]))
        .min(1)
        .optional(),
      search: z.string().min(1).max(500).optional().describe("Full-text search; words are AND'd"),
      log_pattern: z.string().min(1).max(100).optional().describe("Pattern hash from get_application_status"),
      source: z
        .enum(["auto", "agent", "otel"])
        .optional()
        .describe("Container logs (agent) or OpenTelemetry (otel)"),
    },
  ),
];

const isReadTool = (name: string): name is CorootReadTool => (READ_TOOLS as readonly string[]).includes(name);

const baseUrl = (url: string): URL => new URL(url.endsWith("/") ? url : `${url}/`);

export const corootConnector: Connector<"coroot", CorootSession> = {
  kind: "coroot",
  open: async (source, secrets): Promise<OpenConnection<CorootSession>> => {
    const base = baseUrl(source.config.settings.url);
    const authorization = `Bearer ${secrets["apiKey"] ?? ""}`;
    const transport = new StreamableHTTPClientTransport(new URL("mcp", base), {
      requestInit: { headers: { Authorization: authorization } },
    });
    const client = new Client({ name: APP_NAME, version: "1" });
    // The SDK types `sessionId` as `string | undefined` on the class but `?: string` on Transport; same shape at runtime.
    await client.connect(transport as Transport);
    const close = async (): Promise<void> => {
      await transport.terminateSession().catch(() => undefined);
      await client.close();
    };

    const raw = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      const result = toolResult.parse(
        await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS }),
      );
      const text = result.content.flatMap((c) => (c.text === undefined ? [] : [c.text])).join("\n");
      if (result.isError) throw new Error(`Coroot: ${text || "the call failed"}`);
      return parseText(text);
    };

    try {
      // The setting may be the project's name or its id; Coroot's select_project wants the id.
      const projects = z.record(z.string(), z.string()).parse(await raw("list_projects", {}));
      const wanted = source.config.settings.project;
      const match = Object.entries(projects).find(([name, id]) => id === wanted || name === wanted);
      if (!match) {
        const names = Object.keys(projects);
        throw new Error(
          `Coroot has no project "${wanted}" for this key. ${names.length ? `Available: ${names.join(", ")}.` : "The key can't see any project."}`,
        );
      }
      const [name, id] = match;
      await raw("select_project", { project_id: id });

      const session: CorootSession = {
        project: { id, name },
        call: (tool, args) => {
          // Defence in depth: nothing outside the read allowlist is ever sent, whatever calls this.
          if (!isReadTool(tool)) throw new Error(`Refused Coroot tool ${String(tool)}.`);
          return raw(tool, args);
        },
        role: async () => {
          const response = await fetch(new URL("api/user", base), {
            headers: { Authorization: authorization },
            signal: AbortSignal.timeout(ROLE_TIMEOUT_MS),
          }).catch(() => null);
          if (!response?.ok) return null;
          const user = z
            .object({ role: z.string().optional() })
            .safeParse(await response.json().catch(() => null));
          return user.success ? (user.data.role ?? null) : null;
        },
      };
      return { handle: session, close };
    } catch (error: unknown) {
      await close().catch(() => undefined);
      throw error;
    }
  },
  test: async (session): Promise<ConnectionTestResult> => {
    const apps = z
      .object({ total: z.number().optional() })
      .loose()
      .parse(await session.call("list_applications", {}));
    const role = await session.role();
    const summary = `Coroot · project ${session.project.name} · ${apps.total ?? "?"} applications${role ? ` · role ${role}` : ""}`;
    const warnings =
      role === "Viewer"
        ? []
        : [
            role
              ? `This key has the ${role} role, which can resolve alerts. Tracewise never offers that tool, but a Viewer key makes it impossible even if every app check failed.`
              : "Couldn't read this key's role. Use a Viewer service account so Coroot itself refuses writes.",
          ];
    return { ok: true, summary, warnings };
  },
  tools: TOOLS,
};
