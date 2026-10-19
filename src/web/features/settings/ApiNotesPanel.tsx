import { type ReactElement, useState } from "react";
import type { SavedApiDocs } from "../../../shared/schemas/data-source.js";
import { errorText } from "../../shared/api/http.js";
import { useApiDocs, useForgetApiDocs } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";

const DocRow = ({ doc }: { readonly doc: SavedApiDocs }): ReactElement => {
  const forget = useForgetApiDocs();
  const [confirming, setConfirming] = useState(false);
  const keyAs = doc.keyAs ? `${doc.keyAs.in}: ${doc.keyAs.name}` : null;
  return (
    <li className="api-note source-card">
      <div className="row">
        <Icon name="file-text" size={16} />
        <span className="grow">
          <b>{doc.provider}</b>{" "}
          {doc.baseUrl ? (
            <code>{doc.baseUrl}</code>
          ) : (
            <span className="muted">address not confirmed</span>
          )}
        </span>
        {keyAs ? <Pill tone="neutral">{keyAs}</Pill> : null}
        <Button
          variant={confirming ? "danger" : "ghost"}
          size="sm"
          icon="trash-2"
          busy={forget.isPending}
          aria-label={confirming ? `Confirm forgetting ${doc.provider}` : `Forget ${doc.provider}`}
          onClick={() => {
            if (!confirming) {
              setConfirming(true);
              return;
            }
            forget.mutate(doc.provider);
          }}
        >
          {confirming ? "Forget" : undefined}
        </Button>
      </div>
      {doc.notes ? <p className="api-note-text muted">{doc.notes}</p> : null}
      {forget.error ? <span className="field-error">{errorText(forget.error)}</span> : null}
    </li>
  );
};

/** What agents learned from API providers' docs, shared across projects. Empty → hidden, so it never clutters. */
export const ApiNotesPanel = (): ReactElement | null => {
  const docs = useApiDocs().data ?? [];
  if (docs.length === 0) return null;
  return (
    <Panel title="Saved API notes" className="settings-group">
      <p className="muted">What agents learned from providers' docs; forget one to make them re-read it.</p>
      <ul className="api-notes">
        {docs.map((doc) => (
          <DocRow key={doc.provider} doc={doc} />
        ))}
      </ul>
    </Panel>
  );
};
