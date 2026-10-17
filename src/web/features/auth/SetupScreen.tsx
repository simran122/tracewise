"use no memo";
// React Hook Form's `register` and `reset` keep field state outside React: the compiler would memoize `register(…)`
// so a field never re-registers after `reset` and shows stale or empty values (e.g. the saved Jira key).

import { zodResolver } from "@hookform/resolvers/zod";
import type { ReactElement } from "react";
import { useForm, useFormState } from "react-hook-form";
import { z } from "zod";
import { passwordSchema, usernameSchema } from "../../../shared/schemas/auth.js";
import { useSetup } from "../../shared/api/auth.js";
import { errorText } from "../../shared/api/http.js";
import { Button } from "../../shared/ui/Button.js";
import { TextField } from "../../shared/ui/Field.js";
import { AuthLayout } from "./AuthLayout.js";

const setupFormSchema = z
  .object({ username: usernameSchema, password: passwordSchema, confirm: z.string() })
  .refine((values) => values.password === values.confirm, {
    message: "The passwords don't match",
    path: ["confirm"],
  });

type SetupForm = z.infer<typeof setupFormSchema>;

/** First visit only: create the one local account. Touch ID is offered right after. */
export const SetupScreen = ({ onCreated }: { readonly onCreated: () => void }): ReactElement => {
  const setup = useSetup();
  const form = useForm<SetupForm>({
    resolver: zodResolver(setupFormSchema),
    defaultValues: { username: "", password: "", confirm: "" },
  });
  const { errors } = useFormState({ control: form.control });
  return (
    <AuthLayout title="Create your account">
      <form
        className="stack"
        noValidate
        onSubmit={(event) =>
          void form.handleSubmit(({ username, password }) => {
            setup.mutate({ username, password }, { onSuccess: onCreated });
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
          autoComplete="new-password"
          error={errors.password?.message}
          {...form.register("password")}
        />
        <TextField
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          error={errors.confirm?.message}
          {...form.register("confirm")}
        />
        {setup.error ? (
          <p className="field-error" role="alert">
            {errorText(setup.error)}
          </p>
        ) : null}
        <Button type="submit" variant="primary" busy={setup.isPending}>
          Create account
        </Button>
      </form>
    </AuthLayout>
  );
};
