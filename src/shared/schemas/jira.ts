import { z } from "zod";

/** A Jira issue key, e.g. `SIL-11047`. Validated before it is ever put into a JQL prompt. */
export const jiraKeySchema = z.string().regex(/^[A-Z][A-Z0-9]+-\d+$/, "Enter a Jira key like PROJ-123");

/** One row in "My work": a Jira issue assigned to you. */
export const jiraTicketSummarySchema = z.object({
  key: z.string().min(1),
  summary: z.string().default(""),
  status: z.string().default(""),
  /** Project key (e.g. `SIL`), used to resolve the Tracewise project. */
  project: z.string().default(""),
  url: z.string().optional(),
  /** ISO timestamp of the last update. */
  updated: z.string().optional(),
});
export type JiraTicketSummary = z.infer<typeof jiraTicketSummarySchema>;

export const jiraCommentSchema = z.object({
  author: z.string().default(""),
  body: z.string().default(""),
  createdAt: z.string().optional(),
});
export type JiraComment = z.infer<typeof jiraCommentSchema>;

/** One ticket's full detail, fetched when you start a run from it. Plain text, never ADF. */
export const jiraTicketSchema = jiraTicketSummarySchema.extend({
  description: z.string().default(""),
  /** The assignee's Atlassian account id; compared in trusted code against the current user (G6). */
  assigneeAccountId: z.string().nullable().default(null),
  comments: z.array(jiraCommentSchema).default([]),
  attachmentNames: z.array(z.string()).default([]),
});
export type JiraTicket = z.infer<typeof jiraTicketSchema>;

/**
 * Result of fetching one ticket for a run. Ownership ("assigned to you") is decided in trusted code by comparing
 * `ticket.assigneeAccountId` with `currentUserAccountId` — never by trusting the model's prose (G6, PLAN §9.3).
 */
export const jiraTicketLookupSchema = z.object({
  ticket: jiraTicketSchema.nullable(),
  currentUserAccountId: z.string().nullable(),
});
export type JiraTicketLookup = z.infer<typeof jiraTicketLookupSchema>;

/**
 * Tracewise's own Atlassian login (Settings → Jira). Status only: tokens never leave the server.
 * `error` is why the last connect attempt failed (Atlassian refused, scopes narrowed, …), shown under the row.
 */
export const jiraConnectionSchema = z.strictObject({
  connected: z.boolean(),
  /**
   * The login's token may write to Jira (`write:jira:agent-interface` granted). Writes still only run after your
   * Approve (PLAN §9.3); false when not connected, or connected before Jira write was asked for (reconnect).
   */
  jiraWrite: z.boolean(),
  /** The Atlassian site, e.g. `acme.atlassian.net`. */
  site: z.string().optional(),
  accountEmail: z.string().optional(),
  error: z.string().optional(),
});
export type JiraConnection = z.infer<typeof jiraConnectionSchema>;

/** What Atlassian's consent page sends back to the OAuth callback (RFC 6749 §4.1.2). Other parameters are ignored. */
export const jiraOAuthCallbackQuerySchema = z.looseObject({
  state: z.string().max(512).optional(),
  code: z.string().max(4096).optional(),
  error: z.string().max(256).optional(),
  error_description: z.string().max(1024).optional(),
});
export type JiraOAuthCallbackQuery = z.infer<typeof jiraOAuthCallbackQuerySchema>;
