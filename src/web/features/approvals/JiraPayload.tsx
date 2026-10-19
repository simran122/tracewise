import type { ReactElement } from "react";
import {
  type JiraActionKind,
  jiraCommentPayloadSchema,
  jiraTransitionPayloadSchema,
} from "../../../shared/schemas/jira-actions.js";
import { useJiraConnection } from "../../shared/api/queries.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Markdown } from "../../shared/ui/Markdown.js";

/** The ticket key, linked to the ticket on your Jira site when it's known. */
const IssueLink = ({ issueKey }: { readonly issueKey: string }): ReactElement => {
  const site = useJiraConnection().data?.site;
  return site ? (
    <a
      className="mono"
      href={`https://${site}/browse/${encodeURIComponent(issueKey)}`}
      target="_blank"
      rel="noreferrer"
    >
      {issueKey}
    </a>
  ) : (
    <span className="mono">{issueKey}</span>
  );
};

const Raw = ({ input }: { readonly input: Readonly<Record<string, unknown>> }): ReactElement => (
  <CodeBlock code={JSON.stringify(input, null, 2)} label="Exact input" />
);

/** The comment as Jira will show it, then the exact Markdown that is sent. */
const CommentPayload = ({ input }: { readonly input: Readonly<Record<string, unknown>> }): ReactElement => {
  const parsed = jiraCommentPayloadSchema.safeParse(input);
  if (!parsed.success) return <Raw input={input} />;
  return (
    <div className="stack">
      <p>
        Comment on <IssueLink issueKey={parsed.data.issueKey} />
      </p>
      <div className="jira-preview">
        <Markdown>{parsed.data.body}</Markdown>
      </div>
      <CodeBlock code={parsed.data.body} label="Exact comment (Markdown)" />
    </div>
  );
};

const TransitionPayload = ({
  input,
}: {
  readonly input: Readonly<Record<string, unknown>>;
}): ReactElement => {
  const parsed = jiraTransitionPayloadSchema.safeParse(input);
  if (!parsed.success) return <Raw input={input} />;
  return (
    <p className="jira-transition">
      Transition <IssueLink issueKey={parsed.data.issueKey} /> → <b>{parsed.data.toStatus}</b>
    </p>
  );
};

/** What each kind of Jira draft shows: the exact payload that is sent on Approve. */
export const JIRA_PAYLOAD: Readonly<
  Record<JiraActionKind, (props: { readonly input: Readonly<Record<string, unknown>> }) => ReactElement>
> = {
  jiraComment: CommentPayload,
  jiraTransition: TransitionPayload,
};

export const JIRA_TITLE: Readonly<Record<JiraActionKind, string>> = {
  jiraComment: "Comment on Jira",
  jiraTransition: "Move a Jira ticket",
};
