"use no memo";
// React Hook Form's `register` and `reset` keep field state outside React: the compiler would memoize `register(…)`
// so a field never re-registers after `reset` and shows stale or empty values (e.g. the saved Jira key).

import { zodResolver } from "@hookform/resolvers/zod";
import { type ReactElement, useEffect, useState } from "react";
import { useForm, useFormState } from "react-hook-form";
import { z } from "zod";
import { passwordSchema } from "../../../shared/schemas/auth.js";
import {
  touchIdAvailable,
  useAddPasskey,
  useAuthState,
  useChangePassword,
  useRemovePasskey,
  useSignOut,
} from "../../shared/api/auth.js";
import { errorText } from "../../shared/api/http.js";
import { TimeAgo } from "../../shared/ui/TimeAgo.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { TextField } from "../../shared/ui/Field.js";
import { Panel } from "../../shared/ui/Panel.js";
import { useNote } from "../../shared/ui/InlineNote.js";
import { passkeyErrorText } from "../auth/messages.js";
import { Setting } from "./Setting.js";

const changeFormSchema = z
  .object({
    currentPassword: z.string().min(1, "Enter your current password"),
    newPassword: passwordSchema,
    confirm: z.string(),
  })
  .refine((v) => v.newPassword === v.confirm, { message: "The passwords don't match", path: ["confirm"] });

type ChangeForm = z.infer<typeof changeFormSchema>;

const ChangePasswordDialog = ({
  open,
  onClose,
  onChanged,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onChanged: () => void;
}): ReactElement => {
  const change = useChangePassword();
  const form = useForm<ChangeForm>({
    resolver: zodResolver(changeFormSchema),
    defaultValues: { currentPassword: "", newPassword: "", confirm: "" },
  });
  const { errors } = useFormState({ control: form.control });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Change password"
      description="Other browsers will be signed out."
    >
      <form
        className="stack"
        noValidate
        onSubmit={(event) =>
          void form.handleSubmit(({ currentPassword, newPassword }) => {
            change.mutate(
              { currentPassword, newPassword },
              {
                onSuccess: () => {
                  form.reset();
                  onClose();
                  onChanged();
                },
              },
            );
          })(event)
        }
      >
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          error={errors.currentPassword?.message}
          data-autofocus
          {...form.register("currentPassword")}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          hint="At least 10 characters."
          error={errors.newPassword?.message}
          {...form.register("newPassword")}
        />
        <TextField
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          error={errors.confirm?.message}
          {...form.register("confirm")}
        />
        {change.error ? (
          <p className="field-error" role="alert">
            {errorText(change.error)}
          </p>
        ) : null}
        <div className="row">
          <Button type="submit" variant="primary" busy={change.isPending}>
            Change password
          </Button>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Dialog>
  );
};

/** Who is signed in, Touch ID passkeys, password, and sign out. */
export const AccountPanel = (): ReactElement | null => {
  const user = useAuthState().data?.user;
  const add = useAddPasskey();
  const remove = useRemovePasskey();
  const signOut = useSignOut();
  const [changing, setChanging] = useState(false);
  const [note, setNote] = useNote();
  const [canTouchId, setCanTouchId] = useState(false);

  useEffect(() => {
    let active = true;
    void touchIdAvailable().then((value) => {
      if (active) setCanTouchId(value);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!user) return null;
  return (
    <Panel title="Account" className="settings-group">
      <Setting title={`Signed in as ${user.username}`} help="Sessions last 30 days on this browser.">
        {() => (
          <Button
            variant="quiet"
            icon="log-out"
            busy={signOut.isPending}
            onClick={() => {
              signOut.mutate(undefined);
            }}
          >
            Sign out
          </Button>
        )}
      </Setting>
      <Setting
        title="Touch ID"
        note={note?.key === "touchId" ? note : null}
        help={
          canTouchId
            ? "Sign in with your fingerprint on this Mac."
            : "Touch ID isn't available in this browser."
        }
      >
        {() => (
          <div className="passkeys">
            {user.passkeys.map((passkey) => (
              <div key={passkey.id} className="passkey">
                <span className="grow">
                  <b>{passkey.name}</b>
                  <span className="muted passkey-meta">
                    added <TimeAgo iso={passkey.createdAt} />
                    {passkey.lastUsedAt ? (
                      <>
                        {" · used "}
                        <TimeAgo iso={passkey.lastUsedAt} />
                      </>
                    ) : null}
                  </span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="trash-2"
                  aria-label={`Remove ${passkey.name}`}
                  busy={remove.isPending && remove.variables === passkey.id}
                  onClick={() => {
                    remove.mutate(passkey.id);
                  }}
                />
              </div>
            ))}
            {canTouchId ? (
              <Button
                size="sm"
                icon="fingerprint"
                busy={add.isPending}
                onClick={() => {
                  add.mutate(
                    user.passkeys.length === 0 ? "This Mac" : `This Mac ${user.passkeys.length + 1}`,
                    {
                      onSuccess: () => {
                        setNote({ key: "touchId", tone: "ok", text: "Touch ID added" });
                      },
                      onError: (error) => {
                        // Cancelling the Touch ID prompt is your choice: clear any old note, say nothing.
                        const text = passkeyErrorText(error);
                        setNote(text ? { key: "touchId", tone: "err", text } : null);
                      },
                    },
                  );
                }}
              >
                {user.passkeys.length === 0 ? "Add Touch ID" : "Add another"}
              </Button>
            ) : null}
          </div>
        )}
      </Setting>
      <Setting
        title="Password"
        help="Your backup when Touch ID isn't available."
        note={note?.key === "password" ? note : null}
      >
        {() => (
          <Button
            variant="quiet"
            onClick={() => {
              setChanging(true);
            }}
          >
            Change password
          </Button>
        )}
      </Setting>
      <ChangePasswordDialog
        open={changing}
        onClose={() => {
          setChanging(false);
        }}
        onChanged={() => {
          setNote({ key: "password", tone: "ok", text: "Password changed" });
        }}
      />
    </Panel>
  );
};
