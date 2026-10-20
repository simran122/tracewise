import { z } from "zod";
import {
  type ApiEndpoint,
  type KeyPlacement,
  isSafeApiUrl,
  keyPlacementSchema,
  knownProvider,
  providerLabel,
} from "../../../shared/schemas/data-source.js";
import type { ApiDocs } from "../api-docs.js";
import { sourceTool } from "./connector.js";
import type { ConnectionTestResult, Connector } from "./connector.js";

const CALL_TIMEOUT_MS = 30_000;
// ponytail: refuses only answers that announce their size; a chunked answer is read whole (tool output is capped).
const MAX_BYTES = 5_000_000;
const ERROR_CHARS = 500;

/** Query parameters that turn a GET into a write on some APIs (Graph API's `method=DELETE`). */
const METHOD_OVERRIDES: ReadonlySet<string> = new Set(["method", "_method"]);

type QueryValue = string | number | boolean;

export interface ApiRequest {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  /** GET when absent. */
  readonly method?: string;
  readonly body?: string;
}

/**
 * The one URL a call may reach: the path under the source's base URL (same origin, same path prefix), the agent's
 * query minus method overrides and the key's own name, then the key, placed as a known provider's docs say or, for
 * an API Tracewise doesn't know, as the agent read in its docs (`keyAs`). Throws, with nothing sent, otherwise.
 */
export const apiRequest = (
  endpoint: ApiEndpoint,
  key: string,
  path: string,
  query: Readonly<Record<string, QueryValue>>,
  keyAs?: KeyPlacement,
): ApiRequest => {
  const placement = endpoint.key ?? keyAs;
  if (!placement)
    throw new Error(
      `Say how ${endpoint.label} takes its key: pass key_as, from its API docs (e.g. a header).`,
    );
  const base = new URL(endpoint.baseUrl);
  const prefix = base.pathname.replace(/\/$/, "");
  const outside = new Error("Paths stay under the API's base path: start with /, no .., \\ or #.");
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#]/.test(path)) throw outside;
  const url = new URL(`${base.origin}${prefix}${path}`);
  if (url.origin !== base.origin || !(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)))
    throw outside;

  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
  const reserved = new Set([...METHOD_OVERRIDES, placement.name.toLowerCase()]);
  for (const name of url.searchParams.keys()) {
    if (reserved.has(name.toLowerCase())) throw new Error(`The query parameter "${name}" is not allowed.`);
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (placement.in === "query") url.searchParams.set(placement.name, key);
  else headers[placement.name] = placement.prefix ? `${placement.prefix} ${key}` : key;
  return { url, headers };
};

const parseBody = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

export interface ApiAnswer {
  readonly status: number;
  readonly body: unknown;
}

interface ApiSession {
  readonly provider: string;
  /** A known provider's: fixed. Otherwise null, and its address is the one you confirmed. */
  readonly known: ApiEndpoint | null;
  /** Only to refuse notes that contain it; never returned. */
  readonly key: string;
  /** Where calls go now; throws while an unknown provider has no confirmed address. */
  endpoint(): ApiEndpoint;
  get(path: string, query: Readonly<Record<string, QueryValue>>, keyAs?: KeyPlacement): Promise<ApiAnswer>;
}

const send = (request: ApiRequest): Promise<Response> =>
  fetch(request.url, {
    method: request.method ?? "GET",
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    // A redirect could carry a query key to another host.
    redirect: "manual",
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

/** One request, read whole: redirects and answers that announce more than 5 MB are refused, with nothing read. */
const receive = async (request: ApiRequest): Promise<{ readonly response: Response; readonly text: string }> => {
  const response = await send(request);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(`The API redirected (HTTP ${response.status}); redirects aren't followed.`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("The answer is over 5 MB: ask for fewer fields or a smaller page.");
  }
  return { response, text: await response.text() };
};

/** Any status is an answer (a 4xx or 5xx is evidence when debugging an app). */
export const sendOnce = async (request: ApiRequest): Promise<ApiAnswer> => {
  const { response, text } = await receive(request);
  return { status: response.status, body: parseBody(text) };
};

/** A failed status throws, with the start of the API's answer. */
export const getOnce = async (request: ApiRequest): Promise<ApiAnswer> => {
  const { response, text } = await receive(request);
  if (!response.ok)
    throw new Error(`The API answered HTTP ${response.status}: ${text.slice(0, ERROR_CHARS)}`);
  return { status: response.status, body: parseBody(text) };
};

const query = z
  .record(z.string().min(1).max(100), z.union([z.string().max(4000), z.number(), z.boolean()]))
  .optional()
  .describe('Query parameters from the docs, e.g. {"fields":"spend,impressions","date_preset":"yesterday"}');

const NOTES_MAX = 20_000;

const noAddress = (provider: string): Error =>
  new Error(
    `No address for ${provider} yet: find its API base URL in its docs and call api_set_address. The user confirms it in the chat before the key is sent there.`,
  );

/**
 * An HTTP API you name (a DSP's reporting API, a weather or sports feed). Tracewise holds the key and adds it to
 * each request; agents send GETs under the API's base path only and get the answer, never the key. For a provider
 * Tracewise doesn't know, an agent finds the address in its docs and the key goes there only after you confirm it
 * in chat. What agents learn from a provider's docs is saved (`docs`) and read by later runs instead of the docs.
 * Personal data in answers is always masked (the settings keep the default; the form doesn't offer it).
 */
export const apiConnector = (docs: ApiDocs): Connector<"api", ApiSession> => ({
  kind: "api",
  open: (source, secrets) => {
    const provider = providerLabel(source.config.settings);
    const known = knownProvider(provider);
    const key = secrets["apiKey"] ?? "";
    const endpoint = (): ApiEndpoint => {
      if (known) return known;
      const baseUrl = docs.get(provider)?.baseUrl;
      if (!baseUrl) throw noAddress(provider);
      return { label: provider, baseUrl, key: null, docsUrl: "", testPath: "/" };
    };
    const session: ApiSession = {
      provider,
      known,
      key,
      endpoint,
      get: (path, params, keyAs) =>
        getOnce(apiRequest(endpoint(), key, path, params, keyAs ?? docs.get(provider)?.keyAs ?? undefined)),
    };
    return Promise.resolve({ handle: session, close: () => Promise.resolve() });
  },
  test: async (session): Promise<ConnectionTestResult> => {
    if (!session.known && !docs.get(session.provider)?.baseUrl) {
      return {
        ok: false,
        summary: "No address yet: during a run an agent finds it in the docs and you confirm it in the chat.",
        warnings: [],
      };
    }
    const endpoint = session.endpoint();
    const host = new URL(endpoint.baseUrl).hostname;
    if (endpoint.key) {
      const answer = await session.get(endpoint.testPath, {});
      return { ok: true, summary: `${endpoint.label} · ${host} · HTTP ${answer.status}`, warnings: [] };
    }
    // How a new API takes its key is learned from its docs during a run: here, only check the address answers.
    const response = await send({
      url: new URL(endpoint.baseUrl.endsWith("/") ? endpoint.baseUrl : `${endpoint.baseUrl}/`),
      headers: {},
    });
    await response.body?.cancel();
    return {
      ok: true,
      summary: `${endpoint.label} · ${host} · answered HTTP ${response.status}`,
      warnings: [],
    };
  },
  tools: [
    sourceTool<ApiSession>({
      name: "api_docs",
      evidence: false,
      description:
        "What earlier runs learned about this API source's provider: its confirmed address, notes from its docs " +
        "(endpoints, fields, how it takes its key). Read these first; read the provider's docs only when there are " +
        "none or they don't cover what you need.",
      input: z.object({}),
      run: (session) => {
        const saved = docs.get(session.provider);
        const address = session.known?.baseUrl ?? saved?.baseUrl ?? null;
        const notes = saved && saved.notes !== "" ? saved.notes : null;
        const docsHint = session.known?.docsUrl ? ` (${session.known.docsUrl})` : "";
        return Promise.resolve({
          provider: session.provider,
          address: address ?? "not confirmed yet: find it in the docs, then api_set_address",
          notes,
          keyAs: session.known?.key ?? saved?.keyAs ?? null,
          ...(notes
            ? { savedAt: saved?.savedAt }
            : {
                next: `No saved notes yet. Read ${session.provider}'s API docs${docsHint}, then api_docs_save.`,
              }),
        });
      },
    }),
    sourceTool<ApiSession>({
      name: "api_set_address",
      description:
        "For a provider Tracewise doesn't know: the API base URL you found in its docs. The user confirms it in the " +
        "chat; only then is the key sent there. Give the docs page that states it.",
      input: z.object({
        address: z
          .string()
          .max(500)
          .refine(isSafeApiUrl, "An https:// base URL, without ? or #")
          .describe("The API's base URL from its docs, e.g. https://api.acme.com/v2"),
        docs_url: z.url().max(500).describe("The docs page that gives this address"),
      }),
      confirm: (args) => {
        const { source, address, docs_url } = args as { source: string; address: string; docs_url: string };
        return `Send the ${source} API key to ${address}? Found in ${docs_url}.`;
      },
      run: (session, args) => {
        if (session.known)
          throw new Error(`${session.provider}'s address is fixed: ${session.known.baseUrl}.`);
        const address = String(args["address"]).replace(/\/+$/, "");
        const saved = docs.saveAddress(session.provider, address);
        return Promise.resolve({ provider: session.provider, address: saved.baseUrl });
      },
    }),
    sourceTool<ApiSession>({
      name: "api_docs_save",
      evidence: false,
      description:
        "Save what you learned from this provider's API docs, so later runs skip reading them: base paths, the " +
        "endpoints and fields you used, paging, limits, and (with key_as) how it takes its key. Replaces earlier notes: " +
        "keep what still holds.",
      input: z.object({
        notes: z.string().min(1).max(NOTES_MAX).describe("Short Markdown notes, facts from the docs only"),
        key_as: keyPlacementSchema.optional().describe("How the API takes its key, if the docs say"),
      }),
      run: (session, args) => {
        const notes = String(args["notes"]);
        if (session.key && notes.includes(session.key)) throw new Error("Notes can't contain the key.");
        const keyAs =
          (args["key_as"] as KeyPlacement | undefined) ?? docs.get(session.provider)?.keyAs ?? null;
        const saved = docs.saveNotes(session.provider, notes, keyAs);
        return Promise.resolve({ provider: saved.provider, savedAt: saved.savedAt });
      },
    }),
    sourceTool<ApiSession>({
      name: "api_get",
      description:
        "GET from an HTTP API source (e.g. a DSP's reporting API). Call api_docs first. GET only; the key is added " +
        "for you and never shown.",
      input: z.object({
        path: z
          .string()
          .min(1)
          .max(2000)
          .describe("Path under the API's base URL, from its docs, e.g. '/act_123/insights'"),
        query,
        key_as: keyPlacementSchema
          .optional()
          .describe(
            'How the API takes its key, from its docs, e.g. {"in":"header","name":"Authorization","prefix":"Bearer"}. ' +
              "Not needed once saved with api_docs_save, or for providers Tracewise knows.",
          ),
      }),
      run: (session, args) =>
        session.get(
          String(args["path"]),
          (args["query"] ?? {}) as Readonly<Record<string, QueryValue>>,
          args["key_as"] as KeyPlacement | undefined,
        ),
    }),
  ],
});
