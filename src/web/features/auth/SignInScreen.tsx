"use no memo";
// React Hook Form's `register` and `reset` keep field state outside React: the compiler would memoize `register(…)`
// so a field never re-registers after `reset` and shows stale or empty values (e.g. the saved Jira key).

import { zodResolver } from "@hookform/resolvers/zod";
import { type ReactElement, useEffect, useState } from "react";
import { useForm, useFormState } from "react-hook-form";
import { type LoginRequest, loginRequestSchema } from "../../../shared/schemas/auth.js";
import { touchIdAvailable, usePasskeySignIn, usePasswordSignIn } from "../../shared/api/auth.js";
import { Button } from "../../shared/ui/Button.js";
import { TextField } from "../../shared/ui/Field.js";
import { AuthLayout } from "./AuthLayout.js";
import { passkeyErrorText, signInErrorText } from "./messages.js";

/** Touch ID first (when a passkey exists on this Mac), password as the backup. */
export const SignInScreen = ({ passkeySignIn }: { readonly passkeySignIn: boolean }): ReactElement => {
  const [touchId, setTouchId] = useState(false);
  const passkey = usePasskeySignIn();
  const password = usePasswordSignIn();
  const form = useForm<LoginRequest>({
    resolver: zodResolver(loginRequestSchema),
    defaultValues: { username: "", password: "" },
  });
  const { errors } = useFormState({ control: form.control });

  useEffect(() => {
    let active = true;
    void touchIdAvailable().then((available) => {
      if (active) setTouchId(available);
    });
    return () => {
      active = false;
    };
  }, []);

  const showTouchId = passkeySignIn && touchId;
  const passkeyProblem = passkey.error ? passkeyErrorText(passkey.error) : null;
  return (
    <AuthLayout
      title="Sign in"
      subtitle={showTouchId ? "Use Touch ID, or your password." : "Use your username and password."}
    >
      {showTouchId ? (
        <div className="stack">
          <Button
            variant="primary"
            icon="fingerprint"
            className="auth-touch-id"
            busy={passkey.isPending}
            onClick={() => {
              passkey.mutate(undefined);
            }}
          >
            Sign in with Touch ID
          </Button>
          {passkeyProblem ? (
            <p className="field-error" role="alert">
              {passkeyProblem}
            </p>
          ) : null}
          <div className="auth-divider" role="separator">
            or use your password
          </div>
        </div>
      ) : null}
      <form
        className="stack"
        noValidate
        onSubmit={(event) =>
          void form.handleSubmit((values) => {
            password.mutate(values);
          })(event)
        }
      >
        <TextField
          label="Username"
          autoComplete="username"
          error={errors.username?.message}
          data-autofocus
          {...form.register("username")}
        />
        <TextField
          label="Password"
          type="password"
          autoComplete="current-password"
          error={errors.password?.message}
          {...form.register("password")}
        />
        {password.error ? (
          <p className="field-error" role="alert">
            {signInErrorText(password.error)}
          </p>
        ) : null}
        <Button type="submit" variant={showTouchId ? "quiet" : "primary"} busy={password.isPending}>
          Sign in
        </Button>
      </form>
      <p className="auth-foot muted">
        Forgot it? On this Mac run <code>npm run account:reset</code> and create the account again.
      </p>
    </AuthLayout>
  );
};
