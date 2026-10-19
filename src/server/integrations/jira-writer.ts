import { z } from "zod";
import type { JiraActionKind } from "../../shared/schemas/jira-actions.js";
import { AtlassianUnavailableError, ValidationError } from "../core/errors.js";
import type { AtlassianToolSession } from "./atlassian-mcp-session.js";

/**
 * Atlassian v2 MCP tools the write path may call, each with the exact arguments allowed (strict: anything else is
 * refused before a request). Only `JiraActionExecutor` holds the writer, and only after your Approve (PLAN §9.3).
 * Never `commentId` (that edits someone's comment), never `fields`/`update`/sprint moves, never `executeWrite` or
 * `executeDestructive`; the one read (`executeRead`) is pinned to listing an issue's transitions.
 */
const WRITE_PATH_CALLS = {
  addOrEditJiraIssueComment: z.strictObject({
    cloudId: z.string().min(1),
    issueIdOrKey: z.string().min(1),
    commentBody: z.string().min(1),
    contentFormat: z.literal("markdown"),
  }),
  transitionJiraIssue: z.strictObject({
    cloudId: z.string().min(1),
    issueIdOrKey: z.string().min(1),
    transitionId: z.string().min(1),
  }),
  executeRead: z.strictObject({
    name: z.literal("listJiraIssueTransitions"),
    cloudId: z.string().min(1),
    inputs: z.strictObject({ issueIdOrKey: z.string().min(1) }),
  }),
} as const;
type WritePathTool = keyof typeof WRITE_PATH_CALLS;

/** The tool each approval kind writes with (also its label on the approval). */
export const JIRA_WRITE_TOOL: Readonly<Record<JiraActionKind, WritePathTool>> = {
  jiraComment: "addOrEditJiraIssueComment",
  jiraTransition: "transitionJiraIssue",
};

/** Refuses any call outside the write path's allowlist, or with arguments it doesn't allow. */
export const assertWritePathCall = (name: string, args: Readonly<Record<string, unknown>>): void => {
  const schema = Object.hasOwn(WRITE_PATH_CALLS, name) ? WRITE_PATH_CALLS[name as WritePathTool] : null;
  if (!schema) throw new ValidationError(`"${name}" isn't on the Jira write path's allowlist.`);
  if (!schema.safeParse(args).success)
    throw new ValidationError(`"${name}" was called with arguments the Jira write path doesn't allow.`);
};

/** One move an issue can make now: its id and the status it lands in. */
export interface JiraTransition {
  readonly id: string;
  readonly toStatus: string;
}

/** Real answer (2026-10-20): `{data:{transitions:[{id, name, to:{name, statusCategory}}, hasScreen, isAvailable]}}`. */
const transitionsSchema = z.object({
  data: z.object({
    transitions: z.array(
      z.object({ id: z.string(), to: z.object({ name: z.string() }), isAvailable: z.boolean().optional() }),
    ),
  }),
});

/** Jira's write path: the one comment or transition you approved. */
export interface JiraWriteTools {
  /** The transitions the issue can take now (a read: retried once on a broken session). */
  transitions(cloudId: string, issueKey: string): Promise<JiraTransition[]>;
  /** Adds a new comment with this exact Markdown. Sent once, never retried. */
  addComment(cloudId: string, issueKey: string, markdown: string): Promise<void>;
  /** Moves the issue by this transition. Sent once, never retried. */
  transition(cloudId: string, issueKey: string, transitionId: string): Promise<void>;
}

/** The write path over the shared Atlassian session, with its own allowlist (the read client keeps its four reads). */
export class AtlassianJiraWriter implements JiraWriteTools {
  constructor(private readonly session: AtlassianToolSession) {}

  async transitions(cloudId: string, issueKey: string): Promise<JiraTransition[]> {
    const raw = await this.call(
      "executeRead",
      { name: "listJiraIssueTransitions", cloudId, inputs: { issueIdOrKey: issueKey } },
      true,
    );
    const parsed = transitionsSchema.safeParse(raw);
    if (!parsed.success)
      throw new AtlassianUnavailableError("Atlassian sent transitions Tracewise can't read.");
    return parsed.data.data.transitions
      .filter((transition) => transition.isAvailable !== false)
      .map((transition) => ({ id: transition.id, toStatus: transition.to.name }));
  }

  async addComment(cloudId: string, issueKey: string, markdown: string): Promise<void> {
    await this.call(
      "addOrEditJiraIssueComment",
      { cloudId, issueIdOrKey: issueKey, commentBody: markdown, contentFormat: "markdown" },
      false,
    );
  }

  async transition(cloudId: string, issueKey: string, transitionId: string): Promise<void> {
    await this.call("transitionJiraIssue", { cloudId, issueIdOrKey: issueKey, transitionId }, false);
  }

  private call(
    name: WritePathTool,
    args: Readonly<Record<string, unknown>>,
    read: boolean,
  ): Promise<unknown> {
    assertWritePathCall(name, args);
    return this.session.callTool(name, args, { reconnect: read });
  }
}
