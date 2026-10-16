import { timingSafeEqual } from "node:crypto";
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

const equalSecret = (presented: string, expected: string): boolean => {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The per-boot token: `Authorization: Bearer …` (curl, tools) or the HttpOnly session cookie (the web app). */
export class TokenGuard implements RequestGuard {
  constructor(private readonly bootToken: string) {}

  matches(presented: string): boolean {
    return equalSecret(presented, this.bootToken);
  }

  check(request: FastifyRequest): GuardResult | null {
    const header = request.headers.authorization;
    const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
    const presented = bearer ?? readCookie(request.headers.cookie, SESSION_COOKIE);
    return presented !== null && this.matches(presented)
      ? null
      : { status: 401, code: "UNAUTHENTICATED", message: "Missing or invalid access token." };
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

export const sessionCookie = (token: string): string =>
  `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
