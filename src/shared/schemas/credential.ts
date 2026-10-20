import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../constants.js";
import { keyPlacementSchema } from "./data-source.js";

export const credentialKindSchema = z.enum(["apiToken", "login"]);
export type CredentialKind = z.infer<typeof credentialKindSchema>;

/** A top-level JSON body field name: letters, digits, `_` or `-`. */
const bodyField = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/, "A body field name, e.g. email");

/** One segment of a token path: a field name or an array index. Never a prototype key. */
const TOKEN_PATH_SEGMENT = /^(?:[A-Za-z_$][A-Za-z0-9_$-]*|\d{1,4})$/;
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

/**
 * How Tracewise logs in to the app with a `login` credential, server-side (PLAN §9.5): one JSON POST with the
 * username and password, the access token read from the answer. Simple logins only: no MFA, OTP, captcha or SSO.
 * Holds no secret; an agent proposes it from the app's code and you approve it.
 */
export const loginRecipeSchema = z.strictObject({
  method: z.literal("POST").default("POST"),
  /** Relative to the app's origin, e.g. `/v1/auth/login`. */
  path: z
    .string()
    .min(2)
    .max(300)
    .regex(/^\/[A-Za-z0-9._~:@/-]*$/, "A path starting with /: letters, digits and . _ ~ : @ - only")
    .refine((path) => !path.startsWith("//") && !path.split("/").some((part) => part === ".." || part === "."), {
      message: "No //, . or .. in the path",
    }),
  usernameField: bodyField.default("email"),
  passwordField: bodyField.default("password"),
  /** Dotted path to the access token in the JSON answer, e.g. `data.accessToken` or `tokens.0.value`. */
  tokenPath: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (path) =>
        path.split(".").every((segment) => TOKEN_PATH_SEGMENT.test(segment) && !PROTOTYPE_KEYS.has(segment)),
      { message: "A dotted path to the token, e.g. data.accessToken" },
    ),
  /** How the token is sent on each call; `Authorization: Bearer …` by default. */
  sendAs: keyPlacementSchema.default({ in: "header", name: "Authorization", prefix: "Bearer" }),
  /** Seconds the token is reused before logging in again; without it, until the app answers 401. */
  lifetimeSeconds: z.number().int().min(30).max(30 * 86_400).optional(),
}).refine((recipe) => recipe.usernameField !== recipe.passwordField, {
  message: "The username and password fields differ",
  path: ["passwordField"],
});
export type LoginRecipe = z.infer<typeof loginRecipeSchema>;

/** One line for people: "POST /v1/auth/login → data.accessToken". */
export const loginRecipeSummary = (recipe: LoginRecipe): string =>
  `${recipe.method} ${recipe.path} → ${recipe.tokenPath}`;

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
  /** A login's recipe, once an agent proposed it and you approved it. */
  login: loginRecipeSchema.optional(),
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
