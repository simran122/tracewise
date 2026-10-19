import { type JiraTicketLookup, type JiraTicketSummary, jiraKeySchema } from "../../shared/schemas/jira.js";
import { ValidationError } from "../core/errors.js";
import { type AtlassianTools, AtlassianToolError } from "./atlassian-mcp-client.js";
import { parseIssue, parseSearch, parseUserInfo } from "./atlassian-payloads.js";
import { type JiraGateway, MY_WORK_LIMIT, myBugsJql } from "./jira-gateway.js";

/** Only what "My work" shows. */
const SUMMARY_FIELDS = ["summary", "status", "updated", "project"] as const;
/** Everything a run starts from; `view: "full"` is what includes `assignee.accountId`, comments and attachments. */
const TICKET_FIELDS = [...SUMMARY_FIELDS, "assignee", "description", "comment", "attachment"] as const;

/**
 * Jira through Atlassian's MCP server directly (no model): ~0.5 s per read instead of a Claude turn. Same answers as
 * `ClaudeJiraGateway` — same JQL, same shared schemas — but parsed from Jira's own JSON, so `assigneeAccountId` is
 * the API's value, not a model's copy (G6). Reads only; the client refuses any other tool.
 */
export class McpJiraGateway implements JiraGateway {
  constructor(private readonly tools: AtlassianTools) {}

  async myTickets(projectKey?: string): Promise<JiraTicketSummary[]> {
    const jql = myBugsJql(projectKey);
    const site = await this.tools.site();
    const raw = await this.tools.call("searchJiraIssuesUsingJql", {
      cloudId: site.cloudId,
      jql,
      maxResults: MY_WORK_LIMIT,
      fields: SUMMARY_FIELDS,
    });
    return parseSearch(raw, site);
  }

  async ticket(key: string): Promise<JiraTicketLookup> {
    const parsed = jiraKeySchema.safeParse(key);
    if (!parsed.success) throw new ValidationError(`"${key}" is not a Jira key`);
    const site = await this.tools.site();
    const [issue, me] = await Promise.all([
      this.tools
        .call("getJiraIssue", {
          cloudId: site.cloudId,
          issueIdOrKey: parsed.data,
          fields: TICKET_FIELDS,
          view: "full",
          responseContentFormat: "markdown",
        })
        // Jira answers an unknown or hidden issue with a tool error; the caller reports "not found".
        .catch((error: unknown) => {
          if (error instanceof AtlassianToolError) return null;
          throw error;
        }),
      this.tools.call("atlassianUserInfo", {}),
    ]);
    return {
      ticket: issue === null ? null : parseIssue(issue, site),
      currentUserAccountId: parseUserInfo(me).accountId,
    };
  }
}
