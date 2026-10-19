import { type ReactElement, useState } from "react";
import { errorText } from "../../shared/api/http.js";
import { useBitbucket, useForgetBitbucket, useSaveBitbucketToken } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { TextField } from "../../shared/ui/Field.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { Setting } from "./Setting.js";

/** Paste (or replace) the Bitbucket access token; it goes to the Keychain only. */
const BitbucketTokenDialog = ({
  replacing,
  onClose,
}: {
  readonly replacing: boolean;
  readonly onClose: () => void;
}): ReactElement => {
  const save = useSaveBitbucketToken();
  const [token, setToken] = useState("");

  const submit = (): void => {
    if (!token.trim()) return;
    save.mutate(token.trim(), { onSuccess: onClose });
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={replacing ? "Replace Bitbucket token" : "Connect Bitbucket"}
      description="Kept in your Keychain."
      width="sm"
      fitContent
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={save.isPending} disabled={!token.trim()} onClick={submit}>
            {replacing ? "Replace" : "Connect"}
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
          label="Access token"
          type="password"
          autoComplete="off"
          placeholder="Paste the token"
          data-autofocus
          error={save.error ? errorText(save.error) : undefined}
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
          }}
        />
      </form>
    </Dialog>
  );
};

/** Settings → Bitbucket: your access token, kept in the Keychain. */
export const BitbucketPanel = (): ReactElement => {
  const status = useBitbucket().data;
  const forget = useForgetBitbucket();
  const [editing, setEditing] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const connected = status?.configured === true;

  return (
    <Panel title="Bitbucket" className="settings-group">
      <Setting
        title="Access token"
        help="Your Bitbucket workspace access"
        note={forget.error ? { tone: "err", text: errorText(forget.error) } : null}
      >
        {() => (
          <>
            {status ? (
              <Pill tone={connected ? "ok" : "neutral"} dot>
                {connected ? "Connected" : "Not connected"}
              </Pill>
            ) : null}
            <Button
              size="sm"
              icon={connected ? "refresh-cw" : "plus"}
              onClick={() => {
                setEditing(true);
              }}
            >
              {connected ? "Replace" : "Connect"}
            </Button>
            {connected ? (
              <Button
                variant={forgetting ? "danger" : "ghost"}
                size="sm"
                icon="trash-2"
                aria-label={
                  forgetting ? "Confirm forgetting the Bitbucket token" : "Forget the Bitbucket token"
                }
                busy={forget.isPending}
                onClick={() => {
                  if (!forgetting) {
                    setForgetting(true);
                    return;
                  }
                  forget.mutate(undefined, {
                    onSettled: () => {
                      setForgetting(false);
                    },
                  });
                }}
              >
                {forgetting ? "Forget" : undefined}
              </Button>
            ) : null}
          </>
        )}
      </Setting>
      {editing ? (
        <BitbucketTokenDialog
          replacing={connected}
          onClose={() => {
            setEditing(false);
          }}
        />
      ) : null}
    </Panel>
  );
};
