import { z } from "zod";
import { jiraKeySchema } from "./jira.js";

/**
 * Approve-only Jira writes (PLAN §9.3). A draft's payload is exactly what is sent after your Approve: the comment's
 * Markdown, or the status to move the ticket to. Nothing else is ever written.
 */

/** Jira Cloud refuses comments over 32,767 characters; drafts stay under this. */
export const JIRA_COMMENT_MAX = 30_000;

/** Jira's own status names are free text ("In Review"); this bounds them. */
const statusNameSchema = z.string().trim().min(1).max(100);

export const jiraCommentPayloadSchema = z.strictObject({
  issueKey: jiraKeySchema,
  /** Markdown (Atlassian's v2 MCP server converts it; it takes no ADF). */
  body: z.string().min(1).max(JIRA_COMMENT_MAX),
});
export type JiraCommentPayload = z.infer<typeof jiraCommentPayloadSchema>;

export const jiraTransitionPayloadSchema = z.strictObject({
  issueKey: jiraKeySchema,
  /** The status to land in; the transition to it is looked up when sending (it depends on the current status). */
  toStatus: statusNameSchema,
});
export type JiraTransitionPayload = z.infer<typeof jiraTransitionPayloadSchema>;

export const JIRA_ACTION_KINDS = ["jiraComment", "jiraTransition"] as const;
export type JiraActionKind = (typeof JIRA_ACTION_KINDS)[number];

/** Payload schema per approval kind (one lookup, no kind switches). */
export const JIRA_PAYLOAD_SCHEMAS = {
  jiraComment: jiraCommentPayloadSchema,
  jiraTransition: jiraTransitionPayloadSchema,
} as const satisfies Readonly<Record<JiraActionKind, z.ZodType>>;

export const isJiraActionKind = (kind: string): kind is JiraActionKind =>
  (JIRA_ACTION_KINDS as readonly string[]).includes(kind);

/** Why a draft exists: one automatic draft per run per purpose; `manual` is "Draft to Jira" on the RCA tab. */
export const JIRA_DRAFT_PURPOSES = ["runStarted", "runSucceeded", "rcaComment", "manual"] as const;
export type JiraDraftPurpose = (typeof JIRA_DRAFT_PURPOSES)[number];

/** drafted: waiting for (or just given) your decision · sending: the write is in flight · sent · failed (Send again). */
export const JIRA_ACTION_STATES = ["drafted", "sending", "sent", "failed"] as const;
export type JiraActionState = (typeof JIRA_ACTION_STATES)[number];

/** Where a Jira draft's write stands; shown on its approval. */
export const jiraActionStatusSchema = z.strictObject({
  state: z.enum(JIRA_ACTION_STATES),
  issueKey: z.string(),
  attempts: z.number().int().min(0),
  /** Why the last attempt failed, or what a send that needed no write found ("Already In Review"). */
  detail: z.string().nullable(),
  sentAt: z.string().nullable(),
});
export type JiraActionStatus = z.infer<typeof jiraActionStatusSchema>;

/** "Draft to Jira" on a run's RCA: the ticket key, unless the run was started from a Jira ticket. */
export const jiraDraftRequestSchema = z.strictObject({ ticketKey: jiraKeySchema.optional() });
export type JiraDraftRequest = z.infer<typeof jiraDraftRequestSchema>;
