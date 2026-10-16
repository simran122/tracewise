import type { FastifyInstance } from "fastify";
import { ScryptPasswordHasher } from "../../src/server/auth/password-hasher.js";

/** Cheap scrypt cost for tests only (production uses N=2^17). */
export const fastPasswordHasher = (): ScryptPasswordHasher =>
  new ScryptPasswordHasher({ N: 1024, r: 8, p: 1 });

export const TEST_USER = { username: "simran", password: "correct horse battery" } as const;

/** The session cookie from a Set-Cookie header, ready for a `cookie` request header. */
export const cookieFrom = (setCookie: string | string[] | number | undefined): string =>
  String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";

/** Creates the account (first visit) and returns headers for a signed-in request. */
export const setUpAccount = async (http: FastifyInstance): Promise<{ readonly cookie: string }> => {
  const response = await http.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
  if (response.statusCode !== 201)
    throw new Error(`Account setup failed: ${response.statusCode} ${response.body}`);
  return { cookie: cookieFrom(response.headers["set-cookie"]) };
};
