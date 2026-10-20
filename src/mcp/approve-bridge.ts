/**
 * Stdio MCP server that Claude Code calls for every permission prompt (`--permission-prompt-tool`).
 * It forwards the prompt to the Tracewise server and returns the decision. It holds no secrets: only the
 * server URL and this session's token, and the server decides everything.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { rcaRevisionSchema } from "../shared/schemas/rca.js";

const url = process.env["DBG_PERMISSION_URL"];
const token = process.env["DBG_SESSION_TOKEN"];
if (!url || !token) {
  process.stderr.write("dbg-bridge: DBG_PERMISSION_URL and DBG_SESSION_TOKEN are required\n");
  process.exit(1);
}
const internalUrl = (path: string): string => new URL(path, url).toString();

/** POSTs to the app's internal API with this session's token. */
const post = async (path: string, body: unknown): Promise<unknown> => {
  const response = await fetch(internalUrl(path), {
    method: "POST",
    headers: { "content-type": "application/json", "x-dbg-session": token },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  return response.json();
};

const text = (value: string): { content: { type: "text"; text: string }[] } => ({
  content: [{ type: "text", text: value }],
});

const decisionSchema = z.union([
  z.strictObject({ behavior: z.literal("allow"), updatedInput: z.record(z.string(), z.unknown()) }),
  z.strictObject({ behavior: z.literal("deny"), message: z.string() }),
]);

const denyUnavailable = (why: string): z.infer<typeof decisionSchema> => ({
  behavior: "deny",
  message: `The approval service is unavailable (${why}). Continue without this action.`,
});

const server = new McpServer({ name: "dbg-bridge", version: "1.0.0" });

server.registerTool(
  "approve",
  {
    description: "Decides whether a tool call may run. Called by Claude Code, not by agents.",
    inputSchema: {
      tool_name: z.string(),
      input: z.record(z.string(), z.unknown()),
      tool_use_id: z.string().optional(),
    },
  },
  async (args) => {
    let decision: z.infer<typeof decisionSchema>;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dbg-session": token },
        body: JSON.stringify({
          toolName: args.tool_name,
          input: args.input,
          toolUseId: args.tool_use_id ?? null,
        }),
      });
      const parsed = decisionSchema.safeParse(await response.json());
      decision = response.ok && parsed.success ? parsed.data : denyUnavailable(`status ${response.status}`);
    } catch (error: unknown) {
      decision = denyUnavailable(error instanceof Error ? error.message : "network error");
    }
    return { content: [{ type: "text", text: JSON.stringify(decision) }] };
  },
);

server.registerTool(
  "ask_lead",
  {
    description:
      "Ask your run's Lead a question when you need context that only another repository or the overall picture can give. " +
      "The Lead answers from its own knowledge and the shared brief. Use sparingly (at most 3 times).",
    inputSchema: { question: z.string().min(5).max(2000) },
  },
  async (args) => {
    try {
      const reply = z
        .strictObject({ answer: z.string() })
        .parse(await post("/internal/ask-lead", { question: args.question }));
      return text(reply.answer);
    } catch (error: unknown) {
      return text(
        `The Lead is unavailable (${error instanceof Error ? error.message : "error"}). Continue and note this as an open question.`,
      );
    }
  },
);

server.registerTool(
  "check_lead_messages",
  {
    description:
      "Read notes the Lead has forwarded to you (for example facts found in other repositories). Call after major steps.",
    inputSchema: {},
  },
  async () => {
    try {
      const reply = z
        .strictObject({ messages: z.array(z.string()) })
        .parse(await post("/internal/lead-messages", {}));
      return text(
        reply.messages.length > 0
          ? reply.messages.map((m, i) => `${i + 1}. ${m}`).join("\n")
          : "No new messages from the Lead.",
      );
    } catch (error: unknown) {
      return text(`Messages are unavailable (${error instanceof Error ? error.message : "error"}).`);
    }
  },
);

server.registerTool(
  "rca_propose_revision",
  {
    description:
      "Propose a corrected RCA when the user says it's wrong or out of date: the complete revised RCA and what changed. " +
      "The user approves it in the chat before it replaces the stored RCA. Build it from what is already known.",
    inputSchema: rcaRevisionSchema.shape,
  },
  async (args) => {
    try {
      const reply = z
        .strictObject({ message: z.string() })
        .parse(await post("/internal/rca-revision", { revision: args }));
      return text(reply.message);
    } catch (error: unknown) {
      return text(
        `Not proposed: the app is unavailable (${error instanceof Error ? error.message : "error"}).`,
      );
    }
  },
);

await server.connect(new StdioServerTransport());
