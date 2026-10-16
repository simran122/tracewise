import { type ReactElement, type ReactNode, useId, useState } from "react";
import type { ApprovalDecisionDto } from "../../../shared/schemas/events.js";
import { errorText } from "../../shared/api/http.js";
import { useDecideApproval } from "../../shared/api/queries.js";
import type { Tone } from "../../shared/lib/status.js";
import { Button } from "../../shared/ui/Button.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Pill } from "../../shared/ui/Pill.js";
import { toast } from "../../shared/ui/Toast.js";
import { toolLabel, toolTarget } from "../runs/conversation.js";

export type ApprovalState = ApprovalDecisionDto | "pending";

const DECISION: Readonly<Record<ApprovalState, { readonly label: string; readonly tone: Tone }>> = {
  pending: { label: "Waiting for you", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  denied: { label: "Denied", tone: "err" },
  expired: { label: "Expired", tone: "neutral" },
};

export interface ApprovalCardProps {
  readonly approvalId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reason: string;
  readonly state: ApprovalState;
  readonly note: string | null;
  /** Context line (run, repo, agent). */
  readonly context?: ReactNode;
}

/** The exact action an agent wants to take, with Approve / Deny. Nothing runs until you decide. */
export const ApprovalCard = ({
  approvalId,
  toolName,
  input,
  reason,
  state,
  note,
  context,
}: ApprovalCardProps): ReactElement => {
  const decide = useDecideApproval();
  const [denyNote, setDenyNote] = useState("");
  const [denying, setDenying] = useState(false);
  const noteId = useId();
  const submit = (approve: boolean): void => {
    const trimmed = denyNote.trim();
    decide.mutate(
      { id: approvalId, decision: trimmed ? { approve, note: trimmed } : { approve } },
      {
        onSuccess: () => {
          toast(
            approve ? "Approved — the agent continues." : "Denied — the agent was told why.",
            approve ? "ok" : "neutral",
          );
        },
        onError: (error) => {
          toast(errorText(error), "err");
        },
      },
    );
  };
  const meta = DECISION[state];
  return (
    <article className="card approval-card" aria-label={`Approval for ${toolLabel(toolName)}`}>
      <header className="row">
        <Icon name="hand" className="approval-icon" />
        <h2 className="grow">
          {toolLabel(toolName)} <span className="muted mono">{toolTarget(toolName, input).slice(0, 80)}</span>
        </h2>
        <Pill tone={meta.tone} dot>
          {meta.label}
        </Pill>
      </header>
      {context ? <div className="muted approval-context">{context}</div> : null}
      <p className="approval-reason">{reason}</p>
      <CodeBlock code={JSON.stringify(input, null, 2)} label="Exact input" />
      {note ? <p className="muted">Note: {note}</p> : null}
      {state === "pending" ? (
        <div className="stack">
          {denying ? (
            <div className="field">
              <label className="field-label" htmlFor={noteId}>
                Why deny? The agent sees this.
              </label>
              <input
                id={noteId}
                className="input"
                value={denyNote}
                placeholder="e.g. don't touch the shared database"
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
              Approve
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
        </div>
      ) : null}
    </article>
  );
};
