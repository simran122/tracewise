import { type ReactElement, useState } from "react";
import type { RunDetail } from "../../../shared/schemas/api.js";
import { errorText, fieldErrors } from "../../shared/api/http.js";
import { useDraftToJira, useJiraConnection } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { TextField } from "../../shared/ui/Field.js";
import { InlineNote, useNote } from "../../shared/ui/InlineNote.js";

const DRAFTED = "Draft waiting in Approvals";

/** Asks which ticket gets the RCA, for a run that wasn't started from one. */
const TicketKeyDialog = ({
  runId,
  onDrafted,
  onClose,
}: {
  readonly runId: string;
  readonly onDrafted: () => void;
  readonly onClose: () => void;
}): ReactElement => {
  const draft = useDraftToJira(runId);
  const [key, setKey] = useState("");
  const submit = (): void => {
    const ticketKey = key.trim().toUpperCase();
    if (!ticketKey) return;
    draft.mutate(
      { ticketKey },
      {
        onSuccess: () => {
          onDrafted();
          onClose();
        },
      },
    );
  };
  const error = draft.error ? (fieldErrors(draft.error)["ticketKey"] ?? errorText(draft.error)) : undefined;
  return (
    <Dialog
      open
      onClose={onClose}
      title="Draft to Jira"
      description="The RCA as a comment; nothing posts until you approve."
      width="sm"
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={draft.isPending} disabled={!key.trim()} onClick={submit}>
            Draft
          </Button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          label="Jira key"
          placeholder="PROJ-123"
          autoComplete="off"
          data-autofocus
          error={error}
          value={key}
          onChange={(event) => {
            setKey(event.target.value);
          }}
        />
      </form>
    </Dialog>
  );
};

/**
 * "Draft to Jira" on the RCA tab: the RCA as a comment draft, approved by you before anything is posted (PLAN §9.3).
 * A run started from a ticket drafts to that ticket; any other run asks for the key. Shown once Jira is connected.
 */
export const DraftToJira = ({ run }: { readonly run: RunDetail }): ReactElement | null => {
  const connected = useJiraConnection().data?.connected === true;
  const draft = useDraftToJira(run.id);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useNote();
  if (!connected) return null;
  const ownTicket = run.trigger === "jira" && run.triggerReference ? run.triggerReference : null;
  return (
    <span className="row">
      <InlineNote note={note} />
      <Button
        size="sm"
        variant="quiet"
        icon="messages-square"
        busy={draft.isPending}
        onClick={() => {
          if (!ownTicket) {
            setAsking(true);
            return;
          }
          draft.mutate(
            {},
            {
              onSuccess: () => {
                setNote({ tone: "ok", text: DRAFTED });
              },
              onError: (error) => {
                setNote({ tone: "err", text: errorText(error) });
              },
            },
          );
        }}
      >
        Draft to Jira
      </Button>
      {asking ? (
        <TicketKeyDialog
          runId={run.id}
          onDrafted={() => {
            setNote({ tone: "ok", text: DRAFTED });
          }}
          onClose={() => {
            setAsking(false);
          }}
        />
      ) : null}
    </span>
  );
};
