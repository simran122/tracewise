import type { FastifyReply, FastifyRequest } from "fastify";

export const SESSION_COOKIE = "dbg_session";

export interface GuardResult {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** Chain of Responsibility for HTTP requests: the first guard that objects stops the request. */
export interface RequestGuard {
  check(request: FastifyRequest): GuardResult | null;
}

const readCookie = (header: string | undefined, name: string): string | null => {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
};

export const sessionToken = (request: FastifyRequest): string | null =>
  readCookie(request.headers.cookie, SESSION_COOKIE);

export interface SessionCheck {
  isSignedIn(token: string | null): boolean;
}

/** Every /api route except sign-in needs a valid session cookie. */
export class SessionGuard implements RequestGuard {
  constructor(private readonly sessions: SessionCheck) {}

  check(request: FastifyRequest): GuardResult | null {
    return this.sessions.isSignedIn(sessionToken(request))
      ? null
      : { status: 401, code: "UNAUTHENTICATED", message: "Sign in first." };
  }
}

/** Browsers send Origin on cross-site requests; only the app's own origins may call the API. */
export class OriginGuard implements RequestGuard {
  constructor(private readonly allowedOrigins: readonly string[]) {}

  check(request: FastifyRequest): GuardResult | null {
    const origin = request.headers.origin;
    if (origin === undefined || this.allowedOrigins.includes(origin)) return null;
    return { status: 403, code: "FORBIDDEN_ORIGIN", message: `Requests from ${origin} are not allowed.` };
  }
}

/** Internal endpoints: loopback only, and never from a browser. */
export class LoopbackOnlyGuard implements RequestGuard {
  check(request: FastifyRequest): GuardResult | null {
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip);
    return loopback && request.headers.origin === undefined
      ? null
      : { status: 403, code: "FORBIDDEN", message: "Internal endpoint." };
  }
}

export const runGuards =
  (guards: readonly RequestGuard[]) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    for (const guard of guards) {
      const result = guard.check(request);
      if (result) {
        await reply.code(result.status).send({ error: result.message, code: result.code });
        return;
      }
    }
  };

/** Lasts as long as the session (30 days), so restarts and reboots keep you signed in. */
export const sessionCookie = (token: string, maxAgeSeconds: number): string =>
  `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;

export const clearedSessionCookie = (): string =>
  `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
