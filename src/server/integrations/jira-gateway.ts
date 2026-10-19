import { z } from "zod";
import {
  type JiraTicketLookup,
  type JiraTicketSummary,
  jiraKeySchema,
  jiraTicketSchema,
  jiraTicketSummarySchema,
} from "../../shared/schemas/jira.js";
import { ValidationError } from "../core/errors.js";
import type { IntegrationSession } from "./integration-session.js";

/** Reads your Jira: "My work" and start-from-ticket. Writes never go through here (PLAN §9.3). */
export interface JiraGateway {
  /** Open BUGS assigned to you, newest first; scoped to one project key when given. */
  myTickets(projectKey?: string): Promise<JiraTicketSummary[]>;
  /**
   * One issue's full detail plus the current user's account id, so the caller can enforce "assigned to you"
   * (G6) in trusted code. `ticket` is null when the issue doesn't exist or you can't see it.
   */
  ticket(key: string): Promise<JiraTicketLookup>;
}

/**
 * Atlassian READ tools. Writes are deliberately absent, so a read proxy can never write.
 *
 * `--setting-sources user` loads every Atlassian server you have authenticated (spike #9: a connected claude.ai
 * connector AND the atlassian plugin), and the model may reach for either, so both servers' read primaries are
 * allowed — whichever it picks, reads work and writes stay impossible.
 */
export const JIRA_READ_TOOLS = [
  // claude.ai Atlassian connector (v1)
  "mcp__claude_ai_Atlassian__getAccessibleAtlassianResources",
  "mcp__claude_ai_Atlassian__atlassianUserInfo",
  "mcp__claude_ai_Atlassian__searchJiraIssuesUsingJql",
  "mcp__claude_ai_Atlassian__getJiraIssue",
  // atlassian plugin (v2) — read primaries only; its executeWrite/executeDestructive are never allowed
  "mcp__plugin_atlassian_atlassian__getAccessibleAtlassianResources",
  "mcp__plugin_atlassian_atlassian__atlassianUserInfo",
  "mcp__plugin_atlassian_atlassian__searchJiraIssuesUsingJql",
  "mcp__plugin_atlassian_atlassian__getJiraIssue",
] as const;

/**
 * One schema for the warm session: a fetch fills the part it asked for (My work → `tickets`, start-from-ticket →
 * `ticket` + `currentUserAccountId`). Each call validates the slice it needs.
 */
export const jiraIntegrationResult = z.object({
  cloudId: z.string().optional(),
  tickets: z.array(jiraTicketSummarySchema).optional(),
  ticket: jiraTicketSchema.nullable().optional(),
  currentUserAccountId: z.string().nullable().optional(),
});

/**
 * Your actionable BUGS, newest first. Tracewise debugs bugs, so feature tasks and stories are excluded.
 * `statusCategory != Done` works across workflows (unlike `resolution = Unresolved`, which this Jira leaves
 * empty on closed tickets, so Done/Rejected would slip through).
 */
const JQL_MINE = "assignee = currentUser() AND issuetype = Bug AND statusCategory != Done ORDER BY updated DESC";

/** The site's cloudId doesn't change; remembering it lets later lookups skip a round-trip (a turn ~= a second). */
let cachedCloudId: string | null = null;

/** Reach the cloudId by the remembered value, or fetch it once. Fewer turns = a faster page. */
const cloudIdStep = (): string =>
  cachedCloudId
    ? `The Atlassian cloudId is ${cachedCloudId}; use it directly — do NOT call getAccessibleAtlassianResources.`
    : "First call getAccessibleAtlassianResources once and use the first resource's id as the cloudId.";

const fetcherPreamble =
  "You are a read-only Jira fetcher. Prefer the mcp__claude_ai_Atlassian__ tools; call each tool at most once.";

export class ClaudeJiraGateway implements JiraGateway {
  constructor(private readonly session: IntegrationSession) {}

  async myTickets(projectKey?: string): Promise<JiraTicketSummary[]> {
    const jql = projectKey ? `project = ${projectKey} AND ${JQL_MINE}` : JQL_MINE;
    const prompt = [
      fetcherPreamble,
      cloudIdStep(),
      `Then search Jira issues once with this JQL (maxResults 25): ${jql}`,
      "Return cloudId and `tickets`, each {key, summary, status, project (the project KEY, e.g. SIL), url, updated (ISO)}.",
      "Return only issues the search returned; if none, return an empty tickets list.",
    ].join("\n");
    const result = await this.session.ask(prompt, jiraIntegrationResult);
    if (result.cloudId) cachedCloudId = result.cloudId;
    return result.tickets ?? [];
  }

  async ticket(key: string): Promise<JiraTicketLookup> {
    const parsed = jiraKeySchema.safeParse(key);
    if (!parsed.success) throw new ValidationError(`"${key}" is not a Jira key`);
    const prompt = [
      fetcherPreamble,
      cloudIdStep(),
      `Then call getJiraIssue for ${parsed.data} (the issue may or may not exist).`,
      "Also call atlassianUserInfo to get the current user's accountId.",
      "Reply with cloudId and:",
      "- ticket: null if the issue does not exist or you cannot read it; otherwise {key, summary, status,",
      "  project (KEY), url, updated (ISO), description (PLAIN TEXT, not ADF), assigneeAccountId (the",
      "  assignee's accountId or null), comments [{author, body, createdAt}], attachmentNames [string]}.",
      "- currentUserAccountId: the accountId from atlassianUserInfo.",
      "Copy accountIds exactly from the tool results; never invent or alter them.",
    ].join("\n");
    const result = await this.session.ask(prompt, jiraIntegrationResult);
    if (result.cloudId) cachedCloudId = result.cloudId;
    return { ticket: result.ticket ?? null, currentUserAccountId: result.currentUserAccountId ?? null };
  }
}
