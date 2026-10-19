import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../constants.js";

export const credentialKindSchema = z.enum(["apiToken", "login"]);
export type CredentialKind = z.infer<typeof credentialKindSchema>;

/** A stored app credential as the UI sees it — never the secret (token or password). */
export const projectCredentialSchema = z.strictObject({
  id: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  label: z.string().min(1).max(60),
  kind: credentialKindSchema,
  /** Email/username for a login; absent for an API token. */
  username: z.string().optional(),
  /** Optional target host/URL this credential is for (e.g. the admin panel, an API base). */
  host: z.string().optional(),
  createdAt: z.string(),
});
export type ProjectCredentialDto = z.infer<typeof projectCredentialSchema>;

const base = {
  environment: z.enum(ENVIRONMENT_KINDS),
  label: z.string().trim().min(1, "Give it a label").max(60),
  host: z.string().trim().max(200).optional(),
};

/** Adding a credential. The secret (token or password) is sent once and goes straight to the Keychain. */
export const addCredentialSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("apiToken"), token: z.string().min(1, "Paste the API token") }),
  z.strictObject({
    ...base,
    kind: z.literal("login"),
    username: z.string().trim().min(1, "Enter the email or username"),
    password: z.string().min(1, "Enter the password"),
  }),
]);
export type AddCredential = z.infer<typeof addCredentialSchema>;
