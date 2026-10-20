import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import {
  type LoginRecipe,
  type ProjectCredentialDto,
  loginRecipeSchema,
} from "../../shared/schemas/credential.js";
import { type ApiEndpoint, type KeyPlacement, keyPlacementSchema } from "../../shared/schemas/data-source.js";
import type { CredentialSecret } from "../application/project-credentials.js";
import { errorWithCause } from "../core/errors.js";
import type { AppLoginSessions, LoginToken } from "./app-logins.js";
import { type ApiAnswer, apiRequest, sendOnce } from "./connectors/api.js";
import type { DataTool } from "./data-tools.js";
import { PiiMasker } from "./pii-masker.js";
import { tokenScrubber } from "./redactor.js";

/** The project's app credentials as the data tools see them (implemented by `ProjectCredentialService`). */
export interface AppCredentialLookup {
  forEnvironment(projectId: string, environment: EnvironmentKind): ProjectCredentialDto[];
  secretFor(projectId: string, environment: EnvironmentKind, id: string): Promise<CredentialSecret | null>;
}

/** Saves a login credential's recipe (implemented by `ProjectCredentialService`). */
export interface LoginRecipeWriter {
  forEnvironment(projectId: string, environment: EnvironmentKind): ProjectCredentialDto[];
  saveLoginRecipe(projectId: string, id: string, recipe: LoginRecipe): ProjectCredentialDto;
}

/** Where the project's app runs in an environment (implemented by `ProjectStore`). */
export interface DeploymentLookup {
  get(
    projectId: string,
  ): { environment(kind: EnvironmentKind): { readonly urls: readonly { readonly url: string }[] } } | null;
}

const HTTP_METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];
/** Methods that only read: nothing to undo. GET and HEAD also carry no body. */
const READ_METHODS: ReadonlySet<HttpMethod> = new Set(["GET", "HEAD", "OPTIONS"]);
const BODYLESS_METHODS: ReadonlySet<HttpMethod> = new Set(["GET", "HEAD"]);
const PREVIEW_BODY_CHARS = 500;

const appRequestInput = z
  .strictObject({
    credential: z.string().min(1).max(120).describe("The credential's id, from app_credentials_list"),
    method: z.enum(HTTP_METHODS).default("GET"),
    url: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .describe(
        "Full URL on the credential's host or one of this environment's app URLs, query string included",
      ),
    body: z.string().max(100_000).optional().describe("Request body (e.g. JSON); not for GET or HEAD"),
    content_type: z.string().min(1).max(100).default("application/json").describe("The body's content type"),
    key_as: keyPlacementSchema
      .default({ in: "header", name: "Authorization", prefix: "Bearer" })
      .describe(
        'Where the token goes, as the app\'s code expects it: {"in":"header","name":"Authorization","prefix":"Bearer"} ' +
          '(the default), {"in":"header","name":"X-Api-Key"} or {"in":"query","name":"api_key"}',
      ),
  })
  .refine((input) => input.body === undefined || !BODYLESS_METHODS.has(input.method), {
    message: "GET and HEAD requests have no body.",
    path: ["body"],
  });
type AppRequestInput = z.infer<typeof appRequestInput>;

/**
 * Whether a URL is where a credential may go: its own host (a bare host matches any scheme; one with a scheme, that
 * origin only), or one of the environment's app URLs (same origin).
 */
const permitsTarget = (host: string | undefined, appUrls: readonly string[], target: URL): boolean => {
  const allowedHost = host?.trim().toLowerCase();
  if (allowedHost) {
    const withScheme = /^https?:\/\//.test(allowedHost);
    const url = withScheme ? allowedHost : `http://${allowedHost}`;
    if (
      URL.canParse(url) &&
      (withScheme ? new URL(url).origin === target.origin : new URL(url).host === target.host)
    )
      return true;
  }
  return appUrls.some((appUrl) => URL.canParse(appUrl) && new URL(appUrl).origin === target.origin);
};

const NEEDS_RECIPE = "Needs a login recipe: propose one with app_login_recipe_propose.";

/** How a request carries the token, for people: "header Authorization: Bearer <token>". */
const placementText = (placement: KeyPlacement): string =>
  placement.in === "header"
    ? `header ${placement.name}: ${placement.prefix ? `${placement.prefix} ` : ""}<token>`
    : `query ?${placement.name}=<token>`;

/** The whole recipe, plainly, for the confirmation: what is sent where, and where the token comes from. */
const recipeText = (recipe: LoginRecipe): string =>
  `${recipe.method} ${recipe.path} with JSON {"${recipe.usernameField}": <username>, "${recipe.passwordField}": ` +
  `<password>}; token from ${recipe.tokenPath}, sent as ${placementText(recipe.sendAs)}` +
  (recipe.lifetimeSeconds === undefined
    ? "; reused until the app answers 401."
    : `; reused for ${String(recipe.lifetimeSeconds)} s.`);

/** Lists this environment's app credentials by id, label, kind and host. Never a secret, a username or an email. */
export const appCredentialsListTool = (credentials: AppCredentialLookup): DataTool => ({
  name: "app_credentials_list",
  description:
    "Lists the app credentials the user saved for this run's environment (API tokens, logins): id, label, kind and " +
    "host, never the secret. Call the app with one through app_request; a login needs a login recipe first.",
  input: z.strictObject({}),
  run: (_args, context) => {
    const saved = credentials.forEnvironment(context.projectId, context.environment);
    return Promise.resolve(
      saved.length === 0
        ? `No app credentials are saved for the ${context.environment} environment.`
        : JSON.stringify(
            saved.map((credential) => ({
              id: credential.id,
              label: credential.label,
              kind: credential.kind,
              ...(credential.host ? { host: credential.host } : {}),
              use: credential.kind === "apiToken" || credential.login ? "app_request" : NEEDS_RECIPE,
            })),
            null,
            2,
          ),
    );
  },
});

/** The value at a dotted path (`data.accessToken`, `tokens.0`), own properties only. */
const valueAt = (body: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (value, segment) =>
        value !== null && typeof value === "object" && Object.hasOwn(value, segment)
          ? (value as Readonly<Record<string, unknown>>)[segment]
          : undefined,
      body,
    );

const SIMPLE_LOGINS_ONLY = "Only one-request logins work (no MFA, OTP, captcha or SSO).";

/**
 * Logs in with a recipe, server-side: the password goes only in this request's body, to the origin the approved call
 * goes to; the token comes from the answer. Neither is ever in an error: the caller scrubs both.
 */
const logIn = async (
  recipe: LoginRecipe,
  origin: string,
  label: string,
  secret: CredentialSecret,
): Promise<LoginToken> => {
  const fail = (why: string): Error => new Error(`Logging in as "${label}" failed: ${why} ${SIMPLE_LOGINS_ONLY}`);
  if (!secret.username) throw fail("it has no username.");
  let answer: ApiAnswer;
  try {
    answer = await sendOnce({
      url: new URL(`${origin}${recipe.path}`),
      method: recipe.method,
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ [recipe.usernameField]: secret.username, [recipe.passwordField]: secret.secret }),
    });
  } catch (error: unknown) {
    throw fail(errorWithCause(error));
  }
  if (answer.status < 200 || answer.status >= 300) {
    throw fail(
      `${recipe.method} ${recipe.path} answered HTTP ${String(answer.status)}. Check the recipe's path and field ` +
        "names in the app's code, or ask the user to check the saved password.",
    );
  }
  const token = valueAt(answer.body, recipe.tokenPath);
  if (typeof token !== "string" || token === "") {
    const fields =
      answer.body !== null && typeof answer.body === "object" ? Object.keys(answer.body).slice(0, 20).join(", ") : "";
    throw fail(
      `its answer has no token at ${recipe.tokenPath}${fields ? ` (top-level fields: ${fields})` : ""}. Check the ` +
        "recipe's tokenPath; if the app needs a second step, it can't log in here.",
    );
  }
  return { token, lifetimeSeconds: recipe.lifetimeSeconds ?? null };
};

/**
 * An HTTP request to the project's app with one of its credentials, made by the server: an API token is added there;
 * a login logs in first with its recipe (the token is kept in memory for the run, renewed once on a 401). Token and
 * password are scrubbed from the answer, so the agent never sees either. Only to the credential's host or the
 * environment's app URLs, never redirected. An approved action: the permission chain asks (Manual) or approves on the
 * record (Auto); in production it asks every time, in both modes, and the answer's personal data is masked. The
 * login is part of the approved call: it needs no approval of its own.
 */
export const appRequestTool = (
  credentials: AppCredentialLookup,
  deployments: DeploymentLookup,
  logins: AppLoginSessions,
): DataTool => ({
  name: "app_request",
  description:
    "Calls the project's app (its API) with a credential from app_credentials_list: an API token is added " +
    "server-side; a login logs in server-side with its login recipe and sends the token as the recipe says (key_as " +
    "is ignored). You never see the token or password. Only to the credential's host or this environment's app " +
    "URLs. Returns the status and body, errors included. The user approves each call in Manual mode, and every call " +
    "in production.",
  input: appRequestInput,
  action: "appCredential",
  preview: (raw) => {
    const args = raw as AppRequestInput;
    const body = args.body === undefined ? "" : ` with body ${args.body.slice(0, PREVIEW_BODY_CHARS)}`;
    return {
      action: `Call the app with the credential "${args.credential}"`,
      command: `${args.method} ${args.url}${body}`,
      undo: READ_METHODS.has(args.method)
        ? "Nothing to undo: it only reads."
        : `A ${args.method} may change data in the app; Tracewise can't undo it.`,
    };
  },
  run: async (raw, context) => {
    const args = raw as AppRequestInput;
    const credential = credentials
      .forEnvironment(context.projectId, context.environment)
      .find((saved) => saved.id === args.credential);
    if (!credential) {
      throw new Error(
        `No app credential "${args.credential}" in the ${context.environment} environment: call app_credentials_list.`,
      );
    }
    const recipe = credential.login;
    if (credential.kind === "login" && !recipe) {
      throw new Error(
        `"${credential.label}" is a login without a login recipe: find the app's login endpoint in its code and ` +
          "propose one with app_login_recipe_propose.",
      );
    }
    const target = new URL(args.url);
    if (target.username || target.password || target.hash)
      throw new Error("No user, password or # in the URL.");
    const appUrls =
      deployments
        .get(context.projectId)
        ?.environment(context.environment)
        .urls.map((appUrl) => appUrl.url) ?? [];
    if (!permitsTarget(credential.host, appUrls, target)) {
      throw new Error(
        `${target.host} isn't where "${credential.label}" may go: use ${credential.host ? `its host (${credential.host}) or ` : ""}one of this environment's app URLs.`,
      );
    }
    const secret = await credentials.secretFor(context.projectId, context.environment, credential.id);
    if (!secret) throw new Error(`The secret of "${credential.label}" is gone: ask the user to add it again.`);
    // The token or password, plus every login token this call gets: none of them may come back.
    const secrets = [secret.secret];
    const scrub = (text: string): string => tokenScrubber(...secrets)(text);
    const send = (key: string, placement: KeyPlacement): Promise<ApiAnswer> => {
      const endpoint: ApiEndpoint = {
        label: credential.label,
        baseUrl: target.origin,
        key: placement,
        docsUrl: "",
        testPath: "/",
      };
      const request = apiRequest(endpoint, key, target.pathname, Object.fromEntries(target.searchParams));
      return sendOnce({
        ...request,
        method: args.method,
        ...(args.body === undefined
          ? {}
          : { body: args.body, headers: { ...request.headers, "content-type": args.content_type } }),
      });
    };
    try {
      let answer: ApiAnswer;
      if (recipe) {
        // A changed recipe is a new session: the old one's token isn't reused.
        const session = `${credential.id}\n${JSON.stringify(recipe)}`;
        const login = (): Promise<LoginToken> => logIn(recipe, target.origin, credential.label, secret);
        const token = await logins.token(context.runId, session, login);
        secrets.push(token);
        answer = await send(token, recipe.sendAs);
        if (answer.status === 401) {
          // The token expired or was revoked: log in again once and retry once; a second 401 is the answer.
          const renewed = await logins.token(context.runId, session, login, token);
          secrets.push(renewed);
          answer = await send(renewed, recipe.sendAs);
        }
      } else {
        answer = await send(secret.secret, args.key_as);
      }
      const visible = context.environment === "production" ? new PiiMasker([]).mask(answer) : answer;
      return scrub(JSON.stringify(visible));
    } catch (error: unknown) {
      throw new Error(scrub(errorWithCause(error)));
    }
  },
});

const proposeInput = z.strictObject({
  credential: z.string().min(1).max(120).describe("The login credential's id, from app_credentials_list"),
  recipe: loginRecipeSchema.describe(
    "How the app logs in, from its code: the POST path, the body's username and password field names, the dotted " +
      "path to the access token in the JSON answer, how the token is sent, and (only if the app reports none) its " +
      "lifetime in seconds",
  ),
});
type ProposeInput = z.infer<typeof proposeInput>;

/**
 * An agent proposes how a login credential logs in (its recipe), from the app's code. A confirmation: it changes
 * Tracewise's own configuration, so the user is asked every time, in every environment and mode, with the recipe
 * shown plainly; saved (and audited) only on their yes.
 */
export const appLoginRecipeProposeTool = (credentials: LoginRecipeWriter): DataTool => ({
  name: "app_login_recipe_propose",
  description:
    "For a login credential (email/username + password) without a login recipe: propose how the app logs in, read " +
    "from its code (its login route and handler). The user confirms it; then app_request logs in server-side and " +
    "you never see the password or token. Simple logins only: one JSON POST that returns a token in its answer " +
    "(no MFA, OTP, captcha or SSO).",
  input: proposeInput,
  confirm: (raw) => {
    const { credential, recipe } = raw as ProposeInput;
    return `Save this login recipe for "${credential}"? ${recipeText(recipe)}`;
  },
  run: (raw, context) => {
    const { credential: id, recipe } = raw as ProposeInput;
    const credential = credentials
      .forEnvironment(context.projectId, context.environment)
      .find((saved) => saved.id === id && saved.kind === "login");
    if (!credential) {
      throw new Error(`No login credential "${id}" in the ${context.environment} environment: call app_credentials_list.`);
    }
    credentials.saveLoginRecipe(context.projectId, credential.id, recipe);
    return Promise.resolve(`Saved. Call app_request with the credential "${id}": Tracewise logs in for you.`);
  },
});
