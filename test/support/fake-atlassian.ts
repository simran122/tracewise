import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { UrlOpener } from "../../src/server/core/url-opener.js";
import type {
  AtlassianReadTool,
  AtlassianTools,
} from "../../src/server/integrations/atlassian-mcp-client.js";
import { ATLASSIAN_REQUESTED_SCOPES } from "../../src/server/integrations/atlassian-oauth.js";
import type { AtlassianSite } from "../../src/server/integrations/atlassian-payloads.js";
import type { JiraTransition, JiraWriteTools } from "../../src/server/integrations/jira-writer.js";

export const MCP_URL = "https://mcp.atlassian.com/v2/mcp";
const AUTH_SERVER = "https://auth.atlassian.test/tenant-1";

/** A sample of what Atlassian's protected-resource metadata publishes (2026-10-20): reads and writes alike. */
const PUBLISHED_SCOPES = [
  ...ATLASSIAN_REQUESTED_SCOPES,
  "delete:jira:agent-interface",
  "manage:jira:agent-interface",
  "write:confluence:agent-interface",
  "write:all:twg",
];

export interface FakeOAuthOptions {
  readonly accessToken?: string;
  readonly refreshToken?: string;
  /** What the token endpoint says it granted; the requested scopes (reads + Jira write) by default. */
  readonly grantedScope?: string;
}

/**
 * Atlassian's OAuth side over a fake `fetch`: protected-resource and authorization-server metadata, dynamic client
 * registration and the token endpoint. Records every request so tests can check what was sent.
 */
export const fakeAtlassianOAuth = (
  options: FakeOAuthOptions = {},
): { fetch: FetchLike; requests: { url: string; body: string }[] } => {
  const requests: { url: string; body: string }[] = [];
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: FetchLike = (input, init) => {
    const url = String(input);
    const body =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : "";
    requests.push({ url, body });
    if (url.includes("/.well-known/oauth-protected-resource")) {
      return Promise.resolve(
        json({ resource: MCP_URL, authorization_servers: [AUTH_SERVER], scopes_supported: PUBLISHED_SCOPES }),
      );
    }
    if (
      url.includes("/.well-known/oauth-authorization-server") ||
      url.includes("/.well-known/openid-configuration")
    ) {
      return Promise.resolve(
        json({
          issuer: AUTH_SERVER,
          authorization_endpoint: `${AUTH_SERVER}/authorize`,
          token_endpoint: `${AUTH_SERVER}/token`,
          registration_endpoint: `${AUTH_SERVER}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        }),
      );
    }
    if (url === `${AUTH_SERVER}/register`) {
      return Promise.resolve(json({ ...(JSON.parse(body) as object), client_id: "tracewise-client-1" }, 201));
    }
    if (url === `${AUTH_SERVER}/token`) {
      return Promise.resolve(
        json({
          access_token: options.accessToken ?? "access-token-1",
          refresh_token: options.refreshToken ?? "refresh-token-1",
          token_type: "Bearer",
          expires_in: 3600,
          scope: options.grantedScope ?? ATLASSIAN_REQUESTED_SCOPES.join(" "),
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  return { fetch, requests };
};

/** Captures the consent URL instead of opening a browser. */
export class CapturingOpener implements UrlOpener {
  readonly opened: URL[] = [];

  open(url: URL): Promise<void> {
    this.opened.push(url);
    return Promise.resolve();
  }

  get last(): URL {
    const url = this.opened.at(-1);
    if (!url) throw new Error("nothing was opened");
    return url;
  }
}

export const SITE: AtlassianSite = { cloudId: "cloud-1", url: "https://acme.atlassian.net", name: "acme" };
/** What `atlassianUserInfo` really answers on the v2 server (2026-10-20): the account id only, no email or name. */
export const ME = { accountId: "712020:me-0001" };
const ME_EMAIL = "me@acme.test";

/** A `getJiraIssue` answer in the shape the v2 server returns (`view: "full"`, markdown bodies). */
export const issuePayload = (overrides: Record<string, unknown> = {}): unknown => ({
  data: {
    id: "55584",
    key: "ABC-123",
    appliedContentFormat: "markdown",
    fields: {
      summary: "Cart total crashes",
      project: { id: "10042", key: "SIL", name: "Silverpush", projectTypeKey: "software" },
      status: {
        name: "In Progress",
        id: "3",
        statusCategory: { id: 4, key: "indeterminate", name: "In Progress" },
      },
      updated: "2026-10-16T16:51:05.524+0530",
      assignee: { accountId: ME.accountId, emailAddress: ME_EMAIL, displayName: "Me", active: true },
      description: "Clicking **Checkout** throws `null.toFixed`.",
      comment: {
        comments: [
          {
            author: { displayName: "QA Bot" },
            created: "2026-10-16T17:00:00.000+0530",
            // Bodies markdown can't carry arrive as ADF on some sites.
            body: {
              type: "doc",
              version: 1,
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Seen on " },
                    { type: "mention", attrs: { id: "x", text: "@Me" } },
                    { type: "hardBreak" },
                    { type: "text", text: "since 2.3" },
                  ],
                },
              ],
            },
          },
        ],
        total: 1,
        startAt: 0,
        maxResults: 1,
      },
      attachment: [{ filename: "trace.har", size: 1 }],
      ...overrides,
    },
  },
});

export const searchPayload = (): unknown => ({
  data: {
    issues: [
      {
        id: "1",
        key: "SIL-2",
        fields: {
          summary: "Login loops",
          status: { name: "To Do" },
          updated: "2026-10-18T09:00:00.000+0000",
          project: { key: "SIL" },
        },
      },
    ],
    isLast: true,
  },
});

/** Atlassian's MCP reads with canned answers; records each call (name + arguments). */
export class FakeAtlassianTools implements AtlassianTools {
  readonly calls: { name: string; args: Readonly<Record<string, unknown>> }[] = [];
  resets = 0;

  constructor(
    private readonly answers: Partial<Record<AtlassianReadTool, () => unknown>> = {
      getAccessibleAtlassianResources: () => ({
        data: [{ id: SITE.cloudId, url: SITE.url, name: SITE.name }],
      }),
      atlassianUserInfo: () => ({ data: ME }),
      searchJiraIssuesUsingJql: searchPayload,
      getJiraIssue: () => issuePayload(),
    },
  ) {}

  call(name: AtlassianReadTool, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    this.calls.push({ name, args });
    const answer = this.answers[name];
    if (!answer) return Promise.reject(new Error(`no fake answer for ${name}`));
    try {
      return Promise.resolve(answer());
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  site(): Promise<AtlassianSite> {
    return Promise.resolve(SITE);
  }

  reset(): Promise<void> {
    this.resets += 1;
    return Promise.resolve();
  }
}

/** One call the fake write path received. */
export type FakeJiraWrite =
  | {
      readonly tool: "addComment";
      readonly cloudId: string;
      readonly issueKey: string;
      readonly body: string;
    }
  | {
      readonly tool: "transition";
      readonly cloudId: string;
      readonly issueKey: string;
      readonly transitionId: string;
    };

/**
 * The Jira write path with no network: records every write (and transitions read), and can be told to fail.
 * Never real Jira in tests.
 */
export class FakeJiraWriter implements JiraWriteTools {
  readonly writes: FakeJiraWrite[] = [];
  transitionReads = 0;
  /** The next writes throw this (e.g. Atlassian refusing); null: they succeed. */
  failWith: Error | null = null;

  constructor(
    public available: JiraTransition[] = [
      { id: "21", toStatus: "In Progress" },
      { id: "31", toStatus: "In Review" },
    ],
  ) {}

  transitions(): Promise<JiraTransition[]> {
    this.transitionReads += 1;
    return Promise.resolve(this.available);
  }

  addComment(cloudId: string, issueKey: string, body: string): Promise<void> {
    return this.record({ tool: "addComment", cloudId, issueKey, body });
  }

  transition(cloudId: string, issueKey: string, transitionId: string): Promise<void> {
    return this.record({ tool: "transition", cloudId, issueKey, transitionId });
  }

  private record(write: FakeJiraWrite): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.writes.push(write);
    return Promise.resolve();
  }
}
