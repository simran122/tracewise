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
import { AtlassianUnavailableError, errorMessage } from "../core/errors.js";
import type { KeychainOAuthProvider } from "./atlassian-oauth.js";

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
    return new AtlassianUnavailableError(
      "Atlassian rejected Tracewise's login. Reconnect in Settings → Jira.",
    );
  if (error instanceof McpError && error.code === REQUEST_TIMED_OUT)
    return new AtlassianUnavailableError("Atlassian didn't answer in time. Try again.");
  return new AtlassianUnavailableError(`Couldn't reach Atlassian: ${errorMessage(error)}`, { cause: error });
};

export interface AtlassianMcpSessionDeps {
  readonly serverUrl: URL;
  readonly provider: KeychainOAuthProvider;
  /** Test seam; the global `fetch` otherwise. */
  readonly fetch?: FetchLike | undefined;
}

export interface CallOptions {
  /**
   * Reconnect once and call again when the session broke. Reads: yes. Writes: no — a lost answer may mean the write
   * landed, and a write is only ever sent again by your explicit click (PLAN §9.3).
   */
  readonly reconnect: boolean;
}

/** Raw tool calls on the one Atlassian session. Only the allowlisted wrappers (read client, Jira writer) hold it. */
export interface AtlassianToolSession {
  callTool(name: string, args: Readonly<Record<string, unknown>>, options: CallOptions): Promise<unknown>;
  reset(): Promise<void>;
}

interface OpenSession {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
}

/**
 * One lazily opened MCP session to Atlassian (streamable HTTP, Tracewise's own OAuth login), shared by the read
 * client and the Jira writer so there is one session and one refresh at a time (Atlassian rotates refresh tokens:
 * two refreshing clients could burn one). It has no allowlist of its own: never hand it to anything else.
 */
export class AtlassianMcpSession implements AtlassianToolSession {
  private session: Promise<OpenSession> | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(private readonly deps: AtlassianMcpSessionDeps) {}

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options: CallOptions,
  ): Promise<unknown> {
    try {
      return await this.callOnce(name, args);
    } catch (error: unknown) {
      if (!options.reconnect || !isConnectionError(error)) throw explain(error);
      await this.reset();
      try {
        return await this.callOnce(name, args);
      } catch (retryError: unknown) {
        throw explain(retryError);
      }
    }
  }

  async reset(): Promise<void> {
    const open = this.session;
    this.session = null;
    const session = await open?.catch(() => null);
    await session?.transport.terminateSession().catch(() => undefined);
    await session?.client.close().catch(() => undefined);
  }

  private async callOnce(name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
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
