import type { DataSourceKind } from "../../shared/schemas/data-source.js";
import type { SourceHealth } from "../../shared/schemas/source-health.js";

/**
 * Network-level connect failures: the source couldn't be reached at all, which is usually the user's own network
 * (VPN or tunnel off), not the remote. Each maps to the code recorded for it (lookup map).
 */
const UNREACHABLE_KEYS: Readonly<Record<string, string>> = {
  "code:ECONNREFUSED": "ECONNREFUSED",
  "code:ETIMEDOUT": "ETIMEDOUT",
  "code:EHOSTUNREACH": "EHOSTUNREACH",
  "code:ENETUNREACH": "ENETUNREACH",
  "code:ENOTFOUND": "ENOTFOUND",
  "code:EAI_AGAIN": "EAI_AGAIN",
  // Tracewise's own connect deadline (covers a TLS handshake that never completes).
  "code:CONNECT_TIMEOUT": "CONNECT_TIMEOUT",
  // ssh2: no SSH handshake within readyTimeout.
  "level:client-timeout": "SSH_HANDSHAKE_TIMEOUT",
  // node-redis: no connection within connectTimeout.
  "class:ConnectionTimeoutError": "CONNECT_TIMEOUT",
  // MongoDB: no server answered within serverSelectionTimeoutMS.
  "class:MongoServerSelectionError": "CONNECT_TIMEOUT",
};

const keysOf = (error: object): string[] => {
  const fields = error as { readonly code?: unknown; readonly level?: unknown };
  return [
    ...(typeof fields.code === "string" ? [`code:${fields.code}`] : []),
    ...(typeof fields.level === "string" ? [`level:${fields.level}`] : []),
    `class:${error.constructor.name}`,
  ];
};

/** Errors to look at: the error, its cause chain, and an AggregateError's members (Node's happy-eyeballs connect). */
const chain = (error: unknown, depth = 0): object[] => {
  if (error === null || typeof error !== "object" || depth > 5) return [];
  const nested = [
    ...("cause" in error ? [error.cause] : []),
    ...(error instanceof AggregateError ? (error.errors as unknown[]) : []),
  ];
  return [error, ...nested.flatMap((inner) => chain(inner, depth + 1))];
};

/** The unreachable code for a connect error (e.g. "ECONNREFUSED"), or null when it's something else (auth, query). */
export const unreachableCode = (error: unknown): string | null => {
  for (const item of chain(error)) {
    for (const key of keysOf(item)) {
      const code = UNREACHABLE_KEYS[key];
      if (code) return code;
    }
  }
  return null;
};

const UNREACHABLE_CODE_PATTERN = new RegExp(
  `\\b(${[...new Set(Object.values(UNREACHABLE_KEYS))].join("|")})\\b`,
);

/** The unreachable code a text names (an agent's excerpt "connect ECONNREFUSED 10.0.0.1:22" → "ECONNREFUSED"). */
export const unreachableCodeIn = (text: string): string | null =>
  UNREACHABLE_CODE_PATTERN.exec(text)?.[1] ?? null;

/** Tracewise's own connect deadline expired. */
export class ConnectTimeoutError extends Error {
  readonly code = "CONNECT_TIMEOUT";

  constructor(ms: number) {
    super(`No connection within ${String(Math.round(ms / 1000))} s.`);
  }
}

/**
 * `promise`, or a {@link ConnectTimeoutError} after `ms`. `onLate` gets a value that arrives after the deadline (to
 * close a connection nobody will use).
 */
export const withDeadline = <T>(promise: Promise<T>, ms: number, onLate?: (value: T) => void): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new ConnectTimeoutError(ms));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (expired) onLate?.(value);
        else resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!expired) reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });

export interface SourceRef {
  readonly id: string;
  readonly name: string;
  readonly kind: DataSourceKind;
  readonly networkHint: string | null;
}

/** The fixed hint agents get for an unreachable source: a precondition to report, never a finding to chase. */
export const unreachableHint = (source: SourceRef, code: string): string =>
  `SOURCE_UNREACHABLE (${code}): Couldn't reach ${source.name}. This is often the user's own network (VPN or tunnel ` +
  `off), not the remote. Don't diagnose the remote from this; record it as an evidence gap and tell the user.` +
  (source.networkHint ? ` The user's note on this source: ${source.networkHint}` : "");

/** A data tool couldn't connect to its source: the agent gets {@link unreachableHint}, the run records it. */
export class SourceUnreachableError extends Error {
  constructor(
    readonly source: SourceRef,
    readonly code: string,
  ) {
    super(unreachableHint(source, code));
  }
}

/** Records what the run saw of its sources (pre-flight and later data tool calls). */
export interface SourceHealthRecorder {
  record(runId: string, health: SourceHealth): void;
}

export const IGNORE_SOURCE_HEALTH: SourceHealthRecorder = { record: () => undefined };

/**
 * The per-run source-health map: one entry per source for the pre-flight (a retry replaces it) and one for later
 * calls, so the same failure seen three times is one entry (run 97dbc07c stored ECONNREFUSED three times).
 */
export class SourceHealthLog implements SourceHealthRecorder {
  private readonly runs = new Map<string, Map<string, SourceHealth>>();

  record(runId: string, health: SourceHealth): void {
    const entries = this.runs.get(runId) ?? new Map<string, SourceHealth>();
    entries.set(`${health.sourceId}\u0000${health.seen}`, health);
    this.runs.set(runId, entries);
  }

  entries(runId: string): SourceHealth[] {
    return [...(this.runs.get(runId)?.values() ?? [])];
  }

  forget(runId: string): void {
    this.runs.delete(runId);
  }
}
