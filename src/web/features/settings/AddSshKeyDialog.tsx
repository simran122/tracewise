import { type ReactElement, useState } from "react";
import type { SshKeyDto } from "../../../shared/schemas/ssh-key.js";
import { errorText } from "../../shared/api/http.js";
import { useAddSshKey, useSshKeyFiles } from "../../shared/api/ssh-keys.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { FieldFrame, TextArea, TextField } from "../../shared/ui/Field.js";
import { InlineNote } from "../../shared/ui/InlineNote.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { Select } from "../../shared/ui/Select.js";

type Via = "import" | "paste";

/** Save a key once: picked from ~/.ssh (read by the app on this Mac) or pasted. It goes to the Keychain only. */
export const AddSshKeyDialog = ({
  onClose,
  onSaved,
}: {
  readonly onClose: () => void;
  /** Called with the new key, e.g. to select it in a server's key picker. */
  readonly onSaved?: (key: SshKeyDto) => void;
}): ReactElement => {
  const add = useAddSshKey();
  const files = useSshKeyFiles(true);
  const found = files.data ?? [];
  const [via, setVia] = useState<Via>("import");
  const [name, setName] = useState("");
  const [file, setFile] = useState<string | null>(null);
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const chosenFile = file ?? found[0] ?? null;
  const optional = passphrase ? { passphrase } : {};

  const done = (key: SshKeyDto): void => {
    onSaved?.(key);
    onClose();
  };

  const save = (): void => {
    const keyName = name.trim() || (via === "import" ? (chosenFile ?? "") : "");
    if (via === "import" && chosenFile) {
      add.mutate({ via, body: { name: keyName, file: chosenFile, ...optional } }, { onSuccess: done });
    } else if (via === "paste") {
      add.mutate({ via, body: { name: keyName, privateKey, ...optional } }, { onSuccess: done });
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Add SSH key"
      description="Saved in your Mac's Keychain; never shown again."
      footer={
        <>
          <InlineNote note={add.error ? { tone: "err", text: errorText(add.error) } : null} />
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={add.isPending}
            disabled={via === "import" ? !chosenFile : !privateKey.trim()}
            onClick={save}
          >
            Save key
          </Button>
        </>
      }
    >
      <div className="form-grid">
        <FieldFrame label="Where is the key?" group wide>
          {({ labelId }) => (
            <SegmentedControl
              label={{ labelledBy: labelId }}
              options={[
                { value: "import", label: "From ~/.ssh" },
                { value: "paste", label: "Paste" },
              ]}
              value={via}
              onChange={setVia}
            />
          )}
        </FieldFrame>
        <TextField
          label="Name"
          placeholder={via === "import" ? (chosenFile ?? "Work key") : "Work key"}
          value={name}
          data-autofocus
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        {via === "import" ? (
          <FieldFrame
            label="Key file"
            hint={
              files.isPending
                ? "Looking in ~/.ssh…"
                : found.length === 0
                  ? "No keys in ~/.ssh: paste it instead."
                  : "Read on this Mac; never sent to the browser."
            }
          >
            {({ id }) => (
              <Select
                id={id}
                options={found.map((f) => ({ value: f, label: `~/.ssh/${f}` }))}
                value={chosenFile}
                placeholder="No key files"
                disabled={found.length === 0}
                onChange={setFile}
              />
            )}
          </FieldFrame>
        ) : (
          <TextArea
            label="Private key"
            wide
            className="mono"
            rows={5}
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
            autoComplete="off"
            spellCheck={false}
            value={privateKey}
            onChange={(event) => {
              setPrivateKey(event.target.value);
            }}
          />
        )}
        <TextField
          label="Passphrase"
          type="password"
          placeholder="Only if the key has one"
          autoComplete="new-password"
          value={passphrase}
          onChange={(event) => {
            setPassphrase(event.target.value);
          }}
        />
      </div>
    </Dialog>
  );
};
