import type { z } from "zod";
import { errorResponseSchema } from "../../../shared/schemas/api.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

interface RequestOptions {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
}

const send = async (path: string, options: RequestOptions): Promise<Response> => {
  const init: RequestInit = { method: options.method ?? "GET", credentials: "same-origin" };
  if (options.signal) init.signal = options.signal;
  if (options.body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, init);
  if (response.ok) return response;
  const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
  throw parsed.success
    ? new ApiError(response.status, parsed.data.code, parsed.data.error)
    : new ApiError(response.status, "HTTP_ERROR", `${response.status} ${response.statusText}`);
};

/** Calls the API and validates the response with the shared schema (external data is untrusted). */
export const request = async <S extends z.ZodType>(
  path: string,
  schema: S,
  options: RequestOptions = {},
): Promise<z.infer<S>> => schema.parse(await (await send(path, options)).json());

/** For endpoints that answer plain text (e.g. Markdown). */
export const requestText = async (path: string, options: RequestOptions = {}): Promise<string> =>
  (await send(path, options)).text();

/** For endpoints that answer 202/204 with no body. */
export const requestVoid = async (path: string, options: RequestOptions = {}): Promise<void> => {
  await send(path, options);
};

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : "Something went wrong.";
