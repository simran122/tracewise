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
