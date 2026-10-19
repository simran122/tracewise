import { z } from "zod";
import type { JiraComment, JiraTicket, JiraTicketSummary } from "../../shared/schemas/jira.js";

/**
 * Atlassian MCP answers (`mcp.atlassian.com/v2/mcp`), parsed at the boundary. Every tool wraps its answer as
 * `{ data: … }`; shapes are loose so extra fields Atlassian adds don't break a read.
 */

// ------------------------------------------------------------------ rich text → plain text

/** Atlassian Document Format: a tree of typed nodes with `text` leaves. */
interface AdfNode {
  readonly type?: string | undefined;
  readonly text?: string | undefined;
  readonly attrs?: Readonly<Record<string, unknown>> | undefined;
  readonly content?: readonly AdfNode[] | undefined;
}

const adfNodeSchema: z.ZodType<AdfNode> = z.lazy(() =>
  z.looseObject({
    type: z.string().optional(),
    text: z.string().optional(),
    attrs: z.record(z.string(), z.unknown()).optional(),
    content: z.array(adfNodeSchema).optional(),
  }),
);

const attr = (node: AdfNode, name: string): string => {
  const value = node.attrs?.[name];
  return typeof value === "string" ? value : "";
};

/** Nodes that don't just concatenate their children (lookup map, no switch). */
const ADF_LEAVES: Readonly<Record<string, (node: AdfNode) => string>> = {
  hardBreak: () => "\n",
  rule: () => "\n---\n",
  mention: (node) => attr(node, "text"),
  emoji: (node) => attr(node, "text") || attr(node, "shortName"),
  inlineCard: (node) => attr(node, "url"),
  blockCard: (node) => attr(node, "url"),
  date: (node) => {
    const stamp = Number(attr(node, "timestamp"));
    return Number.isFinite(stamp) && stamp > 0 ? new Date(stamp).toISOString().slice(0, 10) : "";
  },
  status: (node) => attr(node, "text"),
};

/** Blocks end with a line break so paragraphs, list items and headings stay on their own lines. */
const ADF_BLOCKS: ReadonlySet<string> = new Set([
  "paragraph",
  "heading",
  "listItem",
  "codeBlock",
  "blockquote",
  "panel",
  "tableRow",
  "mediaGroup",
]);

const adfText = (node: AdfNode): string => {
  const leaf = node.type ? ADF_LEAVES[node.type] : undefined;
  if (leaf) return leaf(node);
  const inner = node.text ?? (node.content ?? []).map(adfText).join(node.type === "tableRow" ? " | " : "");
  return node.type && ADF_BLOCKS.has(node.type) ? `${inner}\n` : inner;
};

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

/**
 * Bodies markdown can't represent come as HTML (`appliedContentFormat: "html"`); the run only needs their words.
 * ponytail: tag stripping, not an HTML parser — fine for prompt text, upgrade if formatting ever matters.
 */
const htmlText = (html: string): string =>
  html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|pre|blockquote)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (entity) => HTML_ENTITIES[entity] ?? entity);

/** A description or comment body: markdown / HTML text, or an ADF document. Plain text out, never ADF. */
const richTextSchema = z.union([z.string(), adfNodeSchema]).nullish();

const plainText = (body: z.infer<typeof richTextSchema>, format: string | undefined): string => {
  if (body === null || body === undefined) return "";
  const text = typeof body === "string" ? (format === "html" ? htmlText(body) : body) : adfText(body);
  return text.replace(/\n{3,}/g, "\n\n").trim();
};

// ------------------------------------------------------------------ dates

/** Jira writes `2026-10-16T16:51:05.524+0530`; browsers want ISO 8601 (`+05:30`, or UTC). */
const toIso = (stamp: string | null | undefined): string | undefined => {
  if (!stamp) return undefined;
  const time = Date.parse(stamp.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};

// ------------------------------------------------------------------ tools

const siteSchema = z.looseObject({
  id: z.string().optional(),
  cloudId: z.string().optional(),
  url: z.string().default(""),
  name: z.string().default(""),
});

/** `getAccessibleAtlassianResources`: `{data: [site…]}` (or `{data: {resources: […]}}`). */
const resourcesSchema = z.object({
  data: z.union([z.array(siteSchema), z.object({ resources: z.array(siteSchema) })]),
});

export interface AtlassianSite {
  readonly cloudId: string;
  /** `https://acme.atlassian.net` */
  readonly url: string;
  readonly name: string;
}

/** The first site this login can see (the same choice the Claude proxy made); null when there is none. */
export const parseFirstSite = (raw: unknown): AtlassianSite | null => {
  const { data } = resourcesSchema.parse(raw);
  const sites = Array.isArray(data) ? data : data.resources;
  const first = sites.find((site) => site.cloudId ?? site.id);
  const cloudId = first?.cloudId ?? first?.id;
  return first && cloudId ? { cloudId, url: first.url.replace(/\/$/, ""), name: first.name } : null;
};

/**
 * `atlassianUserInfo`. The v2 server answers only `{data: {accountId}}` (checked 2026-10-20), so `email` is
 * usually absent; the `/me` profile forms (`account_id`, `email`, `emailAddress`) are read if it ever sends them.
 */
const userInfoSchema = z.object({
  data: z
    .looseObject({
      accountId: z.string().optional(),
      account_id: z.string().optional(),
      email: z.string().optional(),
      emailAddress: z.string().optional(),
    })
    .transform((me) => ({ accountId: me.accountId ?? me.account_id ?? null, email: me.email ?? me.emailAddress })),
});

export interface AtlassianUser {
  readonly accountId: string | null;
  readonly email: string | undefined;
}

export const parseUserInfo = (raw: unknown): AtlassianUser => userInfoSchema.parse(raw).data;

const issueFieldsSchema = z.looseObject({
  summary: z.string().nullish(),
  status: z.looseObject({ name: z.string() }).nullish(),
  project: z.looseObject({ key: z.string() }).nullish(),
  updated: z.string().nullish(),
  assignee: z.looseObject({ accountId: z.string().nullish() }).nullish(),
  description: richTextSchema,
  comment: z
    .looseObject({
      comments: z
        .array(
          z.looseObject({
            author: z.looseObject({ displayName: z.string().nullish() }).nullish(),
            body: richTextSchema,
            created: z.string().nullish(),
          }),
        )
        .default([]),
    })
    .nullish(),
  attachment: z.array(z.looseObject({ filename: z.string() })).nullish(),
});

const issueSchema = z.looseObject({
  key: z.string().min(1),
  fields: issueFieldsSchema.default({}),
  appliedContentFormat: z.string().optional(),
});

type Issue = z.infer<typeof issueSchema>;

const summaryOf = (issue: Issue, site: AtlassianSite): JiraTicketSummary => ({
  key: issue.key,
  summary: issue.fields.summary ?? "",
  status: issue.fields.status?.name ?? "",
  project: issue.fields.project?.key ?? issue.key.split("-")[0] ?? "",
  url: site.url ? `${site.url}/browse/${issue.key}` : undefined,
  updated: toIso(issue.fields.updated),
});

/** `searchJiraIssuesUsingJql`: `{data: {issues: […], nextPageToken?, isLast?}}`. */
const searchSchema = z.object({ data: z.looseObject({ issues: z.array(issueSchema).default([]) }) });

export const parseSearch = (raw: unknown, site: AtlassianSite): JiraTicketSummary[] =>
  searchSchema.parse(raw).data.issues.map((issue) => summaryOf(issue, site));

/** `getJiraIssue` with `view: "full"`: `{data: {key, fields: {…}, appliedContentFormat}}`. */
const issueResultSchema = z.object({ data: issueSchema });

export const parseIssue = (raw: unknown, site: AtlassianSite): JiraTicket => {
  const issue = issueResultSchema.parse(raw).data;
  const format = issue.appliedContentFormat;
  const comments: JiraComment[] = (issue.fields.comment?.comments ?? []).map((comment) => ({
    author: comment.author?.displayName ?? "",
    body: plainText(comment.body, format),
    createdAt: toIso(comment.created),
  }));
  return {
    ...summaryOf(issue, site),
    description: plainText(issue.fields.description, format),
    // Straight from Jira's API (not a model's answer), compared with your accountId in trusted code (G6).
    assigneeAccountId: issue.fields.assignee?.accountId ?? null,
    comments,
    attachmentNames: (issue.fields.attachment ?? []).map((file) => file.filename),
  };
};
