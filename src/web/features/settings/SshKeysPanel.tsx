import { type ReactElement, useState } from "react";
import type { SshKeyDto } from "../../../shared/schemas/ssh-key.js";
import { errorText } from "../../shared/api/http.js";
import { useDefaultSshKey, useRemoveSshKey, useSshKeys } from "../../shared/api/ssh-keys.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { AddSshKeyDialog } from "./AddSshKeyDialog.js";

/** Friendly names for SSH key types (lookup map; anything else shows as-is). */
const KEY_TYPE_LABELS: Readonly<Record<string, string>> = {
  "ssh-ed25519": "Ed25519",
  "ssh-rsa": "RSA",
  "ecdsa-sha2-nistp256": "ECDSA P-256",
  "ecdsa-sha2-nistp384": "ECDSA P-384",
  "ecdsa-sha2-nistp521": "ECDSA P-521",
};

const KeyRow = ({ sshKey }: { readonly sshKey: SshKeyDto }): ReactElement => {
  const makeDefault = useDefaultSshKey();
  const remove = useRemoveSshKey();
  const [confirming, setConfirming] = useState(false);
  const servers = sshKey.usedBy.length;
  return (
    <li className="ssh-key">
      <Icon name="key-round" size={16} className="ssh-key-icon" />
      <span className="grow ssh-key-text">
        <span className="ssh-key-title">
          <b>{sshKey.name}</b>
          <span className="muted">{KEY_TYPE_LABELS[sshKey.keyType] ?? sshKey.keyType}</span>
        </span>
        <span className="ssh-key-meta">
          <span className="ssh-key-fingerprint" title={sshKey.fingerprint}>
            {sshKey.fingerprint}
          </span>
          {servers > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="ssh-key-usage" title={sshKey.usedBy.join("\n")}>
                Used by {servers} {servers === 1 ? "server" : "servers"}
              </span>
            </>
          ) : null}
        </span>
        {remove.error ? <span className="field-error">{errorText(remove.error)}</span> : null}
      </span>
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
