import { type ReactElement, useState } from "react";
import {
  type SshKeyDto,
  importSshKeyRequestSchema,
  saveSshKeyRequestSchema,
} from "../../../shared/schemas/ssh-key.js";
import { errorText, fieldErrors } from "../../shared/api/http.js";
import { type AddSshKey, useAddSshKey, useSshKeyFiles } from "../../shared/api/ssh-keys.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { FieldFrame, TextArea, TextField } from "../../shared/ui/Field.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { Select } from "../../shared/ui/Select.js";

type Via = "import" | "paste";
type Errors = Readonly<Record<string, string>>;

/** First message per input, keyed like the server's `fields` (name, file, privateKey, passphrase). */
const issuesByField = (
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
): Errors =>
  Object.fromEntries(
    issues
      .map((issue): readonly [string, string] => [String(issue.path[0] ?? "form"), issue.message])
      .reverse(),
  );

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
  const [checked, setChecked] = useState<Errors>({});
  const chosenFile = file ?? found[0] ?? null;
  // Problems found before sending, else the server's (each under its field).
  const errors: Errors = { ...fieldErrors(add.error), ...checked };
  const fieldless =
    add.error && Object.keys(fieldErrors(add.error)).length === 0 ? errorText(add.error) : null;

  const done = (key: SshKeyDto): void => {
    onSaved?.(key);
    onClose();
  };

  const save = (): void => {
    const optional = passphrase ? { passphrase } : {};
    // Importing: the file name is the default name.
    const keyName = name.trim() || (via === "import" ? (chosenFile ?? "") : "");
    const request: AddSshKey | null =
      via === "import"
        ? chosenFile
          ? { via, body: { name: keyName, file: chosenFile, ...optional } }
          : null
        : { via, body: { name: keyName, privateKey, ...optional } };
    if (!request) {
      setChecked({ file: "Pick a key file, or paste the key." });
      return;
    }
    const parsed = (via === "import" ? importSshKeyRequestSchema : saveSshKeyRequestSchema).safeParse(
      request.body,
    );
    if (!parsed.success) {
      setChecked(issuesByField(parsed.error.issues));
      return;
    }
    setChecked({});
    add.mutate(request, { onSuccess: done });
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Add SSH key"
      description="Saved in your Mac's Keychain; never shown again."
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={add.isPending} onClick={save}>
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
              onChange={(next) => {
                setVia(next);
                setChecked({});
                add.reset();
              }}
            />
          )}
        </FieldFrame>
        <TextField
          label="Name"
          placeholder={via === "import" ? (chosenFile ?? "Work key") : "Work key"}
          value={name}
          error={errors["name"]}
          data-autofocus
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        {via === "import" ? (
          <FieldFrame
            label="Key file"
            error={errors["file"]}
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
                invalid={Boolean(errors["file"])}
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
            error={errors["privateKey"]}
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
          error={errors["passphrase"]}
          onChange={(event) => {
            setPassphrase(event.target.value);
          }}
        />
        {fieldless ? (
          <p className="field-error field-wide" role="alert">
            {fieldless}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
};
