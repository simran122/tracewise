import type { FastifyInstance, FastifyReply, preHandlerAsyncHookHandler } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  authStateSchema,
  changePasswordRequestSchema,
  loginRequestSchema,
  passkeyLoginOptionsSchema,
  passkeyLoginRequestSchema,
  passkeySummarySchema,
  ceremonyOptionsSchema,
  registerPasskeyRequestSchema,
  setupRequestSchema,
} from "../../shared/schemas/auth.js";
import { type AuthService, SESSION_DAYS } from "../auth/auth-service.js";
import { clearedSessionCookie, sessionCookie, sessionToken } from "./guards.js";

const SESSION_SECONDS = SESSION_DAYS * 86_400;

const signedIn = (reply: FastifyReply, token: string, status: number): FastifyReply =>
  reply.header("set-cookie", sessionCookie(token, SESSION_SECONDS)).code(status).send();

/** Sign-in routes: reachable without a session (origin-checked), so the browser can sign in. */
export const registerPublicAuthRoutes = (
  app: FastifyInstance,
  auth: AuthService,
  originOnly: preHandlerAsyncHookHandler,
): void => {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const config = { preHandler: originOnly };

  api.get("/api/auth/state", { ...config, schema: { response: { 200: authStateSchema } } }, (request) =>
    auth.state(sessionToken(request)),
  );

  api.post("/api/auth/setup", { ...config, schema: { body: setupRequestSchema } }, async (request, reply) =>
    signedIn(reply, await auth.setup(request.body.username, request.body.password), 201),
  );

  api.post("/api/auth/login", { ...config, schema: { body: loginRequestSchema } }, async (request, reply) =>
    signedIn(reply, await auth.signInWithPassword(request.body.username, request.body.password), 204),
  );

  api.post(
    "/api/auth/passkey/options",
    { ...config, schema: { response: { 200: passkeyLoginOptionsSchema } } },
    async () => auth.passkeySignInOptions(),
  );

  api.post(
    "/api/auth/passkey",
    { ...config, schema: { body: passkeyLoginRequestSchema } },
    async (request, reply) =>
      signedIn(reply, await auth.signInWithPasskey(request.body.challengeId, request.body.response), 204),
  );

  api.post("/api/auth/logout", config, async (request, reply) => {
    auth.signOut(sessionToken(request));
    return reply.header("set-cookie", clearedSessionCookie()).code(204).send();
  });
};

/** Account routes for a signed-in user (registered inside the session-guarded API). */
export const registerAccountRoutes = (api: FastifyInstance, auth: AuthService): void => {
  const typed = api.withTypeProvider<ZodTypeProvider>();
  const token = (cookie: string | null): string => cookie ?? "";

  typed.post(
    "/api/auth/password",
    { schema: { body: changePasswordRequestSchema } },
    async (request, reply) =>
      signedIn(
        reply,
        await auth.changePassword(
          token(sessionToken(request)),
          request.body.currentPassword,
          request.body.newPassword,
        ),
        204,
      ),
  );

  typed.post(
    "/api/auth/passkeys/options",
    { schema: { response: { 200: ceremonyOptionsSchema } } },
    async (request) => (await auth.passkeyRegistrationOptions(token(sessionToken(request)))).options,
  );

  typed.post(
    "/api/auth/passkeys",
    { schema: { body: registerPasskeyRequestSchema, response: { 201: passkeySummarySchema } } },
    async (request, reply) =>
      reply
        .code(201)
        .send(
          await auth.registerPasskey(token(sessionToken(request)), request.body.name, request.body.response),
        ),
  );

  typed.delete(
    "/api/auth/passkeys/:id",
    { schema: { params: z.strictObject({ id: z.string().min(1).max(512) }) } },
    async (request, reply) => {
      auth.removePasskey(token(sessionToken(request)), request.params.id);
      return reply.code(204).send();
    },
  );
};
