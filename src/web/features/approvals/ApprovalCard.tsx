import { type ReactElement, type ReactNode, useId, useState } from "react";
import type { ApprovalDecisionDto } from "../../../shared/schemas/events.js";
import { errorText } from "../../shared/api/http.js";
import { useDecideApproval, useSendJiraAgain } from "../../shared/api/queries.js";
import type { Tone } from "../../shared/lib/status.js";
import { Button } from "../../shared/ui/Button.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Pill } from "../../shared/ui/Pill.js";
import { InlineNote } from "../../shared/ui/InlineNote.js";
import { type ApprovalKindDto, toolLabel, toolTarget } from "../runs/conversation.js";
import { JIRA_PAYLOAD, JIRA_TITLE } from "./JiraPayload.js";
import { RcaRevisionPayload } from "./RcaRevisionPayload.js";

export type ApprovalState = ApprovalDecisionDto | "pending";

const DECISION: Readonly<Record<ApprovalState, { readonly label: string; readonly tone: Tone }>> = {
  pending: { label: "Waiting for you", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  denied: { label: "Denied", tone: "err" },
  expired: { label: "Expired", tone: "neutral" },
};

/** An approved Jira update's send (PLAN §9.3). */
export interface JiraSendState {
  readonly state: "sending" | "sent" | "failed";
  /** The failure's reason, or a note such as "Already In Review". */
  readonly detail: string | null;
}

const JIRA_SEND: Readonly<Record<JiraSendState["state"], { readonly label: string; readonly tone: Tone }>> = {
  sending: { label: "Sending", tone: "warn" },
  sent: { label: "Sent to Jira", tone: "ok" },
  failed: { label: "Not sent", tone: "err" },
};

export interface ApprovalCardProps {
  readonly approvalId: string;
  readonly kind: ApprovalKindDto;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reason: string;
  readonly state: ApprovalState;
  readonly note: string | null;
  /** Jira drafts only, once approved. */
  readonly jira?: JiraSendState | null;
  /** Context line (run, repo, agent). */
  readonly context?: ReactNode;
}

type PayloadView = (props: { readonly input: Readonly<Record<string, unknown>> }) => ReactElement;

/** How each kind of approval reads (lookup map): its title, its payload, and its buttons' words. */
interface KindView {
  readonly title: (toolName: string, input: Readonly<Record<string, unknown>>) => ReactNode;
  /** The plain name, for the card's accessible label. */
  readonly name: (toolName: string) => string;
  readonly Payload: PayloadView;
  readonly approve: string;
  readonly denyLabel: string;
  readonly denyPlaceholder: string;
}

const ToolPayload: PayloadView = ({ input }) => (
  <CodeBlock code={JSON.stringify(input, null, 2)} label="Exact input" />
);

const jiraView = (kind: "jiraComment" | "jiraTransition"): KindView => ({
  title: () => JIRA_TITLE[kind],
  name: () => JIRA_TITLE[kind],
  Payload: JIRA_PAYLOAD[kind],
  approve: "Approve and send",
  denyLabel: "Why deny? Kept with the draft.",
  denyPlaceholder: "e.g. not ready for review",
});

const KIND_VIEW: Readonly<Record<ApprovalKindDto, KindView>> = {
  tool: {
    title: (toolName, input) => (
      <>
        {toolLabel(toolName)} <span className="muted mono">{toolTarget(toolName, input).slice(0, 80)}</span>
      </>
    ),
    name: toolLabel,
    Payload: ToolPayload,
    approve: "Approve",
    denyLabel: "Why deny? The agent sees this.",
    denyPlaceholder: "e.g. don't touch the shared database",
  },
  jiraComment: jiraView("jiraComment"),
  jiraTransition: jiraView("jiraTransition"),
  rcaRevision: {
    title: () => "Update the RCA",
    name: () => "Update the RCA",
    Payload: RcaRevisionPayload,
    approve: "Update the RCA",
    denyLabel: "Why keep it? Kept with the proposal.",
    denyPlaceholder: "e.g. the root cause is still the host",
  },
};

/** A failed Jira update says why, with Send again: the only way it is ever sent again. */
const JiraSend = ({
  approvalId,
  jira,
}: {
  readonly approvalId: string;
  readonly jira: JiraSendState;
}): ReactElement => {
  const sendAgain = useSendJiraAgain();
  return (
    <div className="stack">
      {jira.detail ? (
        <p className={jira.state === "failed" ? "field-error" : "muted"}>{jira.detail}</p>
      ) : null}
      {jira.state === "failed" ? (
        <div className="row">
          <Button
            icon="refresh-cw"
            busy={sendAgain.isPending}
            onClick={() => {
              sendAgain.mutate(approvalId);
            }}
          >
            Send again
          </Button>
          <InlineNote note={sendAgain.error ? { tone: "err", text: errorText(sendAgain.error) } : null} />
        </div>
      ) : null}
    </div>
  );
};

/** The exact action an agent wants to take (or a Jira update drafted for you), with Approve / Deny. */
export const ApprovalCard = ({
  approvalId,
  kind,
  toolName,
  input,
  reason,
  state,
  note,
  jira = null,
  context,
}: ApprovalCardProps): ReactElement => {
  const decide = useDecideApproval();
  const [denyNote, setDenyNote] = useState("");
  const [denying, setDenying] = useState(false);
  const noteId = useId();
  const submit = (approve: boolean): void => {
    const trimmed = denyNote.trim();
    // Success shows in the card itself: its pill turns Approved / Denied (or Sent) from the live event.
    decide.mutate({ id: approvalId, decision: trimmed ? { approve, note: trimmed } : { approve } });
  };
  const meta = state === "approved" && jira ? JIRA_SEND[jira.state] : DECISION[state];
  const view = KIND_VIEW[kind];
  const { Payload } = view;
  return (
    <article className="card approval-card" aria-label={`Approval for ${view.name(toolName)}`}>
      <header className="row">
        <Icon name="hand" className="approval-icon" />
        <h2 className="grow">{view.title(toolName, input)}</h2>
        <Pill tone={meta.tone} dot>
          {meta.label}
        </Pill>
      </header>
      {context ? <div className="muted approval-context">{context}</div> : null}
      <p className="approval-reason">{reason}</p>
      <Payload input={input} />
      {note ? <p className="muted">Note: {note}</p> : null}
      {state === "approved" && jira ? <JiraSend approvalId={approvalId} jira={jira} /> : null}
      {state === "pending" ? (
        <div className="stack">
          {denying ? (
            <div className="field">
              <label className="field-label" htmlFor={noteId}>
                {view.denyLabel}
              </label>
              <input
                id={noteId}
                className="input"
                value={denyNote}
                placeholder={view.denyPlaceholder}
                onChange={(event) => {
                  setDenyNote(event.target.value);
                }}
              />
            </div>
          ) : null}
          <div className="row">
            <Button
              variant="primary"
              icon="check"
              busy={decide.isPending}
              onClick={() => {
                submit(true);
              }}
            >
              {view.approve}
            </Button>
            {denying ? (
              <Button
                variant="danger"
                icon="x"
                disabled={decide.isPending}
                onClick={() => {
                  submit(false);
                }}
              >
                Deny
              </Button>
            ) : (
              <Button
                variant="quiet"
                onClick={() => {
                  setDenying(true);
                }}
              >
                Deny…
              </Button>
            )}
          </div>
          {/* Under the buttons, never beside them (e.g. "A fix is running: approve this when it ends."). */}
          {decide.error ? <p className="field-error">{errorText(decide.error)}</p> : null}
        </div>
      ) : null}
    </article>
  );
};
