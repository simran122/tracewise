import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, auth } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { APP_NAME } from "../../shared/constants.js";
import { AtlassianUnavailableError, ValidationError, errorMessage } from "../core/errors.js";
import type { KeychainOAuthProvider } from "./atlassian-oauth.js";
import { type AtlassianSite, parseFirstSite } from "./atlassian-payloads.js";

/**
 * The only Atlassian tools Tracewise calls directly: all reads. Anything else (`addCommentToJiraIssue`,
 * `transitionJiraIssue`, …) is refused before a request leaves the app — Jira writes only ever go through an
 * approved action (PLAN §9.3).
 */
export const ATLASSIAN_READ_TOOLS = [
  "getAccessibleAtlassianResources",
  "atlassianUserInfo",
  "searchJiraIssuesUsingJql",
  "getJiraIssue",
] as const;
export type AtlassianReadTool = (typeof ATLASSIAN_READ_TOOLS)[number];

const READ_TOOLS: ReadonlySet<string> = new Set(ATLASSIAN_READ_TOOLS);

/** Reads from Atlassian's MCP server, with no model in between. */
export interface AtlassianTools {
  /** A read tool's JSON answer (`{data: …}`). Any other tool name is refused before the network. */
  call(name: AtlassianReadTool, args: Readonly<Record<string, unknown>>): Promise<unknown>;
  /** The Atlassian site this login reads (cached: a cloudId doesn't change). */
  site(): Promise<AtlassianSite>;
  /** Drops the open session and cached site: after connect, disconnect, or a broken connection. */
  reset(): Promise<void>;
}

/** A tool answered with `isError` (no such issue, bad JQL, no permission): Jira said no, the connection is fine. */
export class AtlassianToolError extends Error {
  constructor(
    readonly tool: string,
    readonly detail: string,
  ) {
    super(`Jira (${tool}): ${detail.slice(0, 300) || "the call failed"}`);
    this.name = "AtlassianToolError";
  }
}

const toolResultSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});

/** Measured 0.44–0.75 s per read (spike 2026-10-19); 20 s means something is wrong, not slow. */
const REQUEST_TIMEOUT_MS = 20_000;
/** Refresh this early, once, so parallel reads never each hit a 401 and race to refresh. */
const REFRESH_AHEAD_MS = 60_000;

/** JSON-RPC codes as plain numbers: `McpError.code` is a number, not the enum. */
const CONNECTION_CLOSED: number = ErrorCode.ConnectionClosed;
const REQUEST_TIMED_OUT: number = ErrorCode.RequestTimeout;

/** Worth one reconnect: the session or the connection broke (server restarted, session expired, token rejected). */
const isConnectionError = (error: unknown): boolean =>
  error instanceof StreamableHTTPError ||
  error instanceof UnauthorizedError ||
  error instanceof TypeError || // fetch failed
  (error instanceof McpError && error.code === CONNECTION_CLOSED);

const explain = (error: unknown): Error => {
  if (error instanceof AtlassianUnavailableError || error instanceof AtlassianToolError) return error;
  if (error instanceof UnauthorizedError)
    return new AtlassianUnavailableError("Atlassian rejected Tracewise's login. Reconnect in Settings → Jira.");
  if (error instanceof McpError && error.code === REQUEST_TIMED_OUT)
    return new AtlassianUnavailableError("Atlassian didn't answer in time. Try again.");
  return new AtlassianUnavailableError(`Couldn't reach Atlassian: ${errorMessage(error)}`, { cause: error });
};

export interface AtlassianMcpClientDeps {
  readonly serverUrl: URL;
  readonly provider: KeychainOAuthProvider;
  /** Test seam; the global `fetch` otherwise. */
  readonly fetch?: FetchLike | undefined;
}

interface OpenSession {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
}

/**
 * One lazily opened MCP session to Atlassian (streamable HTTP, Tracewise's own OAuth login). Calls share it, run in
 * parallel, and reconnect once when the session breaks.
 */
export class AtlassianMcpClient implements AtlassianTools {
  private session: Promise<OpenSession> | null = null;
  private refreshing: Promise<void> | null = null;
  private cachedSite: AtlassianSite | null = null;

  constructor(private readonly deps: AtlassianMcpClientDeps) {}

  async call(name: AtlassianReadTool, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    // Checked at runtime too: the type stops our code, this stops anything that gets past it.
    if (!READ_TOOLS.has(name)) {
      throw new ValidationError(
        `"${name}" isn't an Atlassian read tool. Jira writes only go through an approved action.`,
      );
    }
    try {
      return await this.callOnce(name, args);
    } catch (error: unknown) {
      if (!isConnectionError(error)) throw explain(error);
      await this.reset();
      try {
        return await this.callOnce(name, args);
      } catch (retryError: unknown) {
        throw explain(retryError);
      }
    }
  }

  async site(): Promise<AtlassianSite> {
    if (this.cachedSite) return this.cachedSite;
    const site = parseFirstSite(await this.call("getAccessibleAtlassianResources", {}));
    if (!site) throw new AtlassianUnavailableError("This Atlassian login can't see any Jira site.");
    this.cachedSite = site;
    return site;
  }

  async reset(): Promise<void> {
    const open = this.session;
    this.session = null;
    this.cachedSite = null;
    const session = await open?.catch(() => null);
    await session?.transport.terminateSession().catch(() => undefined);
    await session?.client.close().catch(() => undefined);
  }

  private async callOnce(name: AtlassianReadTool, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    await this.refreshIfExpiring();
    const { client } = await this.open();
    const result = toolResultSchema.parse(
      await client.callTool({ name, arguments: { ...args } }, undefined, { timeout: REQUEST_TIMEOUT_MS }),
    );
    const text = result.content.flatMap((part) => (part.text === undefined ? [] : [part.text])).join("");
    if (result.isError) throw new AtlassianToolError(name, text);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new AtlassianUnavailableError(`Atlassian sent an answer Tracewise can't read (${name}).`);
    }
  }

  private open(): Promise<OpenSession> {
    this.session ??= this.connect().catch((error: unknown) => {
      this.session = null;
      throw error;
    });
    return this.session;
  }

  private async connect(): Promise<OpenSession> {
    if (!(await this.deps.provider.hasTokens())) {
      throw new AtlassianUnavailableError("Atlassian isn't connected. Connect in Settings → Jira.");
    }
    const transport = new StreamableHTTPClientTransport(this.deps.serverUrl, {
      authProvider: this.deps.provider,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
    });
    const client = new Client({ name: APP_NAME, version: "1" });
    // The SDK types `sessionId` as `string | undefined` on the class but `?: string` on Transport; same at runtime.
    await client.connect(transport as Transport, { timeout: REQUEST_TIMEOUT_MS });
    return { client, transport };
  }

  /** One refresh at a time, shortly before expiry (Atlassian rotates refresh tokens: a race could burn one). */
  private refreshIfExpiring(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        if (!(await this.deps.provider.expiresWithin(REFRESH_AHEAD_MS))) return;
        const result = await auth(this.deps.provider, {
          serverUrl: this.deps.serverUrl,
          ...(this.deps.fetch ? { fetchFn: this.deps.fetch } : {}),
        });
        if (result !== "AUTHORIZED") throw new UnauthorizedError();
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }
}
