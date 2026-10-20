import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import type { ProjectCredentialDto } from "../../shared/schemas/credential.js";
import { type ApiEndpoint, keyPlacementSchema } from "../../shared/schemas/data-source.js";
import type { CredentialSecret } from "../application/project-credentials.js";
import { errorWithCause } from "../core/errors.js";
import { apiRequest, sendOnce } from "./connectors/api.js";
import type { DataTool } from "./data-tools.js";
import { PiiMasker } from "./pii-masker.js";
import { tokenScrubber } from "./redactor.js";

/** The project's app credentials as the data tools see them (implemented by `ProjectCredentialService`). */
export interface AppCredentialLookup {
  forEnvironment(projectId: string, environment: EnvironmentKind): ProjectCredentialDto[];
  secretFor(projectId: string, environment: EnvironmentKind, id: string): Promise<CredentialSecret | null>;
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

/** Lists this environment's app credentials by id, label, kind and host. Never a secret, a username or an email. */
export const appCredentialsListTool = (credentials: AppCredentialLookup): DataTool => ({
  name: "app_credentials_list",
  description:
    "Lists the app credentials the user saved for this run's environment (API tokens, logins): id, label, kind and " +
    "host, never the secret. Call the app with an API token through app_request.",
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
              use:
                credential.kind === "apiToken"
                  ? "app_request"
                  : "Not usable by agents yet: ask the user to log in in their browser.",
            })),
            null,
            2,
          ),
    );
  },
});

/**
 * An HTTP request to the project's app with one of its API tokens, made by the server: the token is added there and
 * scrubbed from the answer, so the agent never sees it. Only to the credential's host or the environment's app URLs,
 * never redirected. An approved action: the permission chain asks (Manual) or approves on the record (Auto); in
 * production it asks every time, in both modes, and the answer's personal data is masked.
 */
export const appRequestTool = (
  credentials: AppCredentialLookup,
  deployments: DeploymentLookup,
): DataTool => ({
  name: "app_request",
  description:
    "Calls the project's app (its API) with an API token from app_credentials_list: the app adds the token " +
    "server-side and you never see it. Only to the credential's host or this environment's app URLs. Returns the " +
    "status and body, errors included. The user approves each call in Manual mode, and every call in production.",
  input: appRequestInput,
  action: "appCredential",
  preview: (raw) => {
    const args = raw as AppRequestInput;
    const body = args.body === undefined ? "" : ` with body ${args.body.slice(0, PREVIEW_BODY_CHARS)}`;
    return {
      action: `Call the app with the API token "${args.credential}"`,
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
      .find((saved) => saved.id === args.credential && saved.kind === "apiToken");
    if (!credential) {
      throw new Error(
        `No API token "${args.credential}" in the ${context.environment} environment: call app_credentials_list.`,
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
    if (!secret) throw new Error(`The token of "${credential.label}" is gone: ask the user to add it again.`);
    const scrub = tokenScrubber(secret.secret);
    const endpoint: ApiEndpoint = {
      label: credential.label,
      baseUrl: target.origin,
      key: args.key_as,
      docsUrl: "",
      testPath: "/",
    };
    try {
      const request = apiRequest(
        endpoint,
        secret.secret,
        target.pathname,
        Object.fromEntries(target.searchParams),
      );
      const answer = await sendOnce({
        ...request,
        method: args.method,
        ...(args.body === undefined
          ? {}
          : { body: args.body, headers: { ...request.headers, "content-type": args.content_type } }),
      });
      const visible = context.environment === "production" ? new PiiMasker([]).mask(answer) : answer;
      return scrub(JSON.stringify(visible));
    } catch (error: unknown) {
      throw new Error(scrub(errorWithCause(error)));
    }
  },
});
