/**
 * `dbg-data`: stdio MCP server that Claude Code starts for each agent session. It forwards data tool calls to the
 * Tracewise server and returns the (already redacted) results. It holds no secrets and runs no queries: the
 * server owns credentials and connectors (PLAN §9.5, decision 2026-10-16).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const url = process.env["DBG_INTERNAL_URL"];
const token = process.env["DBG_SESSION_TOKEN"];
if (!url || !token) {
  process.stderr.write("dbg-data: DBG_INTERNAL_URL and DBG_SESSION_TOKEN are required\n");
  process.exit(1);
}

const post = async <T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> => {
  const response = await fetch(new URL(path, url), {
    method: "POST",
    headers: { "content-type": "application/json", "x-dbg-session": token },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`The Tracewise server answered ${response.status}`);
  return schema.parse(await response.json());
};

const toolsSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      inputSchema: z.looseObject({ type: z.literal("object") }),
      // `anthropic/alwaysLoad` on core tools: Claude Code loads them up front instead of behind ToolSearch.
      _meta: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});
const resultSchema = z.object({ text: z.string(), isError: z.boolean() });

// Tools are defined by the Tracewise server (single source), so they're listed and called through the protocol
// handlers directly rather than registered one by one here.
const mcp = new McpServer({ name: "dbg-data", version: "1.0.0" }, { capabilities: { tools: {} } });
const server = mcp.server;

server.setRequestHandler(ListToolsRequestSchema, async () => post("/internal/data/tools", {}, toolsSchema));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const result = await post(
      "/internal/data/call",
      { name: request.params.name, arguments: request.params.arguments ?? {} },
      resultSchema,
    );
    return { content: [{ type: "text", text: result.text }], isError: result.isError };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `Data tools are unavailable (${message}).` }], isError: true };
  }
});

await mcp.connect(new StdioServerTransport());
