import { type ReactElement, useState } from "react";
import type { EnvironmentKind } from "../../../shared/constants.js";
import type { AddCredential, CredentialKind } from "../../../shared/schemas/credential.js";
import { errorText } from "../../shared/api/http.js";
import { useAddCredential } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { FieldFrame, TextField } from "../../shared/ui/Field.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";

const KIND_LABEL: Readonly<Record<CredentialKind, string>> = {
  apiToken: "API token",
  login: "Email + password",
};

/** Adds one app credential for an environment. The secret goes straight to the Keychain. */
export const CredentialDialog = ({
  projectId,
  environment,
  onClose,
}: {
  readonly projectId: string;
  readonly environment: EnvironmentKind;
  readonly onClose: () => void;
}): ReactElement => {
  const add = useAddCredential(projectId);
  const [kind, setKind] = useState<CredentialKind>("apiToken");
  const [label, setLabel] = useState("");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const ready =
    kind === "apiToken" ? Boolean(label.trim() && token) : Boolean(label.trim() && username.trim() && password);

  const submit = (): void => {
    if (!ready) return;
    const common = { environment, label: label.trim() };
    const body: AddCredential =
      kind === "apiToken"
        ? { kind: "apiToken", ...common, token }
        : { kind: "login", ...common, username: username.trim(), password };
    add.mutate(body, { onSuccess: onClose });
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Add credential"
      width="md"
      fitContent
      description="The secret goes to your Keychain only."
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="plus"
            busy={add.isPending}
            disabled={!ready}
            onClick={() => {
              submit();
            }}
          >
            Add
          </Button>
        </>
      }
    >
      <div className="form-grid">
        <FieldFrame group wide label="Type">
          {({ labelId }) => (
            <SegmentedControl
              label={{ labelledBy: labelId }}
              options={[
                { value: "apiToken", label: KIND_LABEL.apiToken },
                { value: "login", label: KIND_LABEL.login },
              ]}
              value={kind}
              onChange={(value) => {
                setKind(value);
              }}
            />
          )}
        </FieldFrame>
        <TextField
          label="Label"
          wide
          placeholder={kind === "login" ? "Admin login" : "Payments API"}
          value={label}
          onChange={(event) => {
            setLabel(event.target.value);
          }}
        />
        {kind === "apiToken" ? (
          <TextField
            label="API token"
            type="password"
            autoComplete="off"
            wide
            placeholder="Paste the token"
            value={token}
            onChange={(event) => {
              setToken(event.target.value);
            }}
          />
        ) : (
          <>
            <TextField
              label="Email or username"
              wide
              autoComplete="off"
              placeholder="admin@example.com"
              value={username}
              onChange={(event) => {
                setUsername(event.target.value);
              }}
            />
            <TextField
              label="Password"
              type="password"
              wide
              autoComplete="off"
              placeholder="Password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
          </>
        )}
        {add.error ? <p className="field-error field-wide">{errorText(add.error)}</p> : null}
      </div>
    </Dialog>
  );
};
