import { type ReactElement, useState } from "react";
import type { SshKeyDto } from "../../../shared/schemas/ssh-key.js";
import { errorText } from "../../shared/api/http.js";
import { useDefaultSshKey, useRemoveSshKey, useSshKeys } from "../../shared/api/ssh-keys.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { InlineNote } from "../../shared/ui/InlineNote.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { AddSshKeyDialog } from "./AddSshKeyDialog.js";

const KeyRow = ({ sshKey }: { readonly sshKey: SshKeyDto }): ReactElement => {
  const makeDefault = useDefaultSshKey();
  const remove = useRemoveSshKey();
  const [confirming, setConfirming] = useState(false);
  const servers = sshKey.usedBy.length;
  return (
    <li className="ssh-key">
      <Icon name="key-round" size={16} />
      <span className="grow ssh-key-text">
        <span>
          <b>{sshKey.name}</b> <span className="muted">{sshKey.keyType}</span>
        </span>
        <code className="cell-ellipsis" title={sshKey.fingerprint}>
          {sshKey.fingerprint}
        </code>
        <span className="muted" title={sshKey.usedBy.join("\n") || undefined}>
          {servers === 0
            ? "Not used yet"
            : `Used by ${String(servers)} ${servers === 1 ? "server" : "servers"}`}
        </span>
      </span>
      <InlineNote note={remove.error ? { tone: "err", text: errorText(remove.error) } : null} />
      {sshKey.isDefault ? (
        <Pill tone="ok">Default</Pill>
      ) : (
        <Button
          variant="quiet"
          size="sm"
          busy={makeDefault.isPending}
          onClick={() => {
            makeDefault.mutate(sshKey.id);
          }}
        >
          Make default
        </Button>
      )}
      <Button
        variant={confirming ? "danger" : "ghost"}
        size="sm"
        icon="trash-2"
        aria-label={confirming ? `Confirm removing ${sshKey.name}` : `Remove ${sshKey.name}`}
        busy={remove.isPending}
        onClick={() => {
          if (confirming) remove.mutate(sshKey.id);
          else setConfirming(true);
        }}
      >
        {confirming ? "Remove" : undefined}
      </Button>
    </li>
  );
};

/** Settings → SSH keys: keys saved once and picked by each server data source. The default is preselected. */
export const SshKeysPanel = (): ReactElement => {
  const { data: keys = [], isPending } = useSshKeys();
  const [adding, setAdding] = useState(false);
  return (
    <Panel
      title="SSH keys"
      className="settings-group"
      actions={
        <Button
          size="sm"
          icon="plus"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add SSH key
        </Button>
      }
    >
      {isPending ? null : keys.length === 0 ? (
        <p className="muted ssh-keys-empty">Save your key once; every server can use it.</p>
      ) : (
        <ul className="ssh-keys">
          {keys.map((sshKey) => (
            <KeyRow key={sshKey.id} sshKey={sshKey} />
          ))}
        </ul>
      )}
      {adding ? (
        <AddSshKeyDialog
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : null}
    </Panel>
  );
};
