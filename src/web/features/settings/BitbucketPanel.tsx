import { type ReactElement, useState } from "react";
import { errorText } from "../../shared/api/http.js";
import { useBitbucket, useForgetBitbucket, useSaveBitbucketToken } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { TextField } from "../../shared/ui/Field.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";

/** Settings → Bitbucket: paste an access token (Keychain) so Tracewise can read your failed pipelines. */
export const BitbucketPanel = (): ReactElement => {
  const status = useBitbucket().data;
  const save = useSaveBitbucketToken();
  const forget = useForgetBitbucket();
  const [token, setToken] = useState("");
  const [forgetting, setForgetting] = useState(false);

  const submit = (): void => {
    if (!token.trim()) return;
    save.mutate(token.trim(), {
      onSuccess: () => {
        setToken("");
      },
    });
  };

  return (
    <Panel
      title="Bitbucket"
      className="settings-group"
      actions={status?.configured ? <Pill tone="ok">Connected</Pill> : undefined}
    >
      <p className="muted">
        A Bitbucket access token (scope: Pipelines read). Stored in your Keychain; used to list failed pipelines.
      </p>
      <form
        className="form-grid"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          label={status?.configured ? "Replace token" : "Access token"}
          type="password"
          autoComplete="off"
          placeholder="Paste your Bitbucket access token"
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
          }}
        />
        {save.error ? <p className="field-error">{errorText(save.error)}</p> : null}
        <div className="row">
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!token.trim()}>
            {status?.configured ? "Update token" : "Save token"}
          </Button>
          {status?.configured ? (
            <Button
              type="button"
              variant={forgetting ? "danger" : "ghost"}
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
              {forgetting ? "Forget token" : "Forget"}
            </Button>
          ) : null}
        </div>
      </form>
    </Panel>
  );
};
