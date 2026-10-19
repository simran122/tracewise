import { AtlassianUnavailableError, ValidationError } from "../core/errors.js";
import type { AtlassianToolSession } from "./atlassian-mcp-session.js";
import { type AtlassianSite, parseFirstSite } from "./atlassian-payloads.js";

export { AtlassianToolError } from "./atlassian-mcp-session.js";

/**
 * The only Atlassian tools the read path calls: all reads. Anything else (`addOrEditJiraIssueComment`,
 * `transitionJiraIssue`, …) is refused before a request leaves the app — Jira writes only ever go through
 * `AtlassianJiraWriter` after your Approve (PLAN §9.3).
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

/** The read path over the shared Atlassian session: four read tools, reconnecting once when the session breaks. */
export class AtlassianMcpClient implements AtlassianTools {
  private cachedSite: AtlassianSite | null = null;

  constructor(private readonly session: AtlassianToolSession) {}

  async call(name: AtlassianReadTool, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    // Checked at runtime too: the type stops our code, this stops anything that gets past it.
    if (!READ_TOOLS.has(name)) {
      throw new ValidationError(
        `"${name}" isn't an Atlassian read tool. Jira writes only go through an approved action.`,
      );
    }
    return this.session.callTool(name, args, { reconnect: true });
  }

  async site(): Promise<AtlassianSite> {
    if (this.cachedSite) return this.cachedSite;
    const site = parseFirstSite(await this.call("getAccessibleAtlassianResources", {}));
    if (!site) throw new AtlassianUnavailableError("This Atlassian login can't see any Jira site.");
    this.cachedSite = site;
    return site;
  }

  async reset(): Promise<void> {
    this.cachedSite = null;
    await this.session.reset();
  }
}
