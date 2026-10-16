import Fastify, { type FastifyInstance } from "fastify";
import { type ZodTypeProvider, serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { z } from "zod";
import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import { appSettingsSchema } from "../../shared/schemas/settings.js";
import {
  approvalDtoSchema,
  chatMessageRequestSchema,
  chatMessageResponseSchema,
  sandboxChoiceRequestSchema,
  runListQuerySchema,
  decisionRequestSchema,
  permissionPromptSchema,
  runDetailSchema,
  runSummarySchema,
  startRunRequestSchema,
} from "../../shared/schemas/api.js";
import { projectSchema } from "../../shared/schemas/project.js";
import type { DebugAgentFacade } from "../application/debug-agent-facade.js";
import { DomainError, TooManyAttemptsError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { AuthService } from "../auth/auth-service.js";
import { registerAccountRoutes, registerPublicAuthRoutes } from "./auth-routes.js";
import { LoopbackOnlyGuard, OriginGuard, SessionGuard, runGuards } from "./guards.js";

export interface HttpOptions {
  readonly facade: DebugAgentFacade;
  readonly auth: AuthService;
  /** Page requests to 127.0.0.1 move to this origin (passkeys need a host name, not an IP). */
  readonly canonicalOrigin?: string;
  readonly allowedOrigins: readonly string[];
  readonly logger: Logger;
  readonly heartbeatMs?: number;
  /** Folder with the built dashboard. Served at "/" when present. */
  readonly webRoot?: string;
}

/** Domain error code → HTTP status (lookup map, no switch). */
const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TOO_MANY_ATTEMPTS: 429,
  ILLEGAL_STATE_TRANSITION: 409,
  STRUCTURED_OUTPUT_INVALID: 502,
  CLAUDE_SESSION_FAILED: 502,
};

const idParams = z.strictObject({ id: z.string().min(1) });

export const buildHttpApp = (options: HttpOptions): FastifyInstance => {
  const { facade } = options;
  const app = Fastify({ logger: false, bodyLimit: 1_048_576 }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  });

  app.setErrorHandler(async (thrown, _request, reply) => {
    const error = thrown instanceof Error ? thrown : new Error(String(thrown));
    if (error instanceof TooManyAttemptsError) reply.header("retry-after", String(error.retryAfterSeconds));
    if (error instanceof DomainError) {
      await reply.code(STATUS_BY_CODE[error.code] ?? 500).send({ error: error.message, code: error.code });
      return;
    }
    const validation = (error as { validation?: unknown }).validation;
    if (validation !== undefined) {
      await reply.code(400).send({ error: error.message, code: "VALIDATION_FAILED" });
      return;
    }
    options.logger.error("Unhandled HTTP error", { error: error.message });
    await reply.code(500).send({ error: "Internal error", code: "INTERNAL" });
  });

  // ------------------------------------------------------------- sign-in
  const originOnly = runGuards([new OriginGuard(options.allowedOrigins)]);
  registerPublicAuthRoutes(app, options.auth, originOnly);

  const canonical = options.canonicalOrigin;
  if (canonical) {
    const host = new URL(canonical).host;
    // The dashboard lives on localhost (passkeys); a bookmark to 127.0.0.1 lands there too. API calls are untouched.
    app.addHook("onRequest", async (request, reply) => {
      const path = request.url.split("?")[0] ?? "";
      if (request.method !== "GET" || path.startsWith("/api/") || path.startsWith("/internal/")) return;
      if (
        request.headers.host &&
        request.headers.host !== host &&
        request.headers.host.startsWith("127.0.0.1")
      ) {
        await reply.redirect(`${canonical}${request.url}`, 302);
      }
    });
  }

  const apiGuards = runGuards([new SessionGuard(options.auth), new OriginGuard(options.allowedOrigins)]);
  app.register((plugin, _opts, done) => {
    const api = plugin.withTypeProvider<ZodTypeProvider>();
    api.addHook("onRequest", apiGuards);

    api.get("/api/health", () => ({ ok: true }));
    registerAccountRoutes(plugin, options.auth);

    // ----------------------------------------------------------- projects
    api.get("/api/projects", { schema: { response: { 200: z.array(projectSchema) } } }, () =>
      facade.listProjects(),
    );

    // Create only: never replaces an existing project (ids are generated from names in the editor).
    api.post(
      "/api/projects",
      { schema: { body: projectSchema, response: { 201: z.strictObject({ id: z.string() }) } } },
      async (request, reply) => {
        await facade.createProject(request.body, "dashboard");
        return reply.code(201).send({ id: request.body.id });
      },
    );

    api.put(
      "/api/projects/:id",
      { schema: { params: idParams, body: projectSchema } },
      async (request, reply) => {
        if (request.body.id !== request.params.id) {
          return reply
            .code(400)
            .send({ error: "Project id in the body must match the URL", code: "VALIDATION_FAILED" });
        }
        await facade.saveProject(request.body, "dashboard");
        return reply.code(204).send();
      },
    );

    // ----------------------------------------------------------- runs
    api.post(
      "/api/runs",
      { schema: { body: startRunRequestSchema, response: { 201: runSummarySchema } } },
      async (request, reply) => reply.code(201).send(await facade.startRun(request.body, "dashboard")),
    );

    api.get(
      "/api/runs",
      {
        schema: {
          querystring: runListQuerySchema,
          response: { 200: z.array(runSummarySchema) },
        },
      },
      (request) => facade.listRuns(request.query),
    );

    api.get(
      "/api/runs/:id",
      { schema: { params: idParams, response: { 200: runDetailSchema } } },
      (request) => facade.getRun(request.params.id),
    );

    api.post("/api/runs/:id/stop", { schema: { params: idParams } }, async (request, reply) => {
      await facade.stopRun(request.params.id, "dashboard");
      return reply.code(202).send();
    });

    api.get(
      "/api/runs/:id/events",
      {
        schema: {
          params: idParams,
          querystring: z.strictObject({ after: z.coerce.number().int().min(0).default(0) }),
        },
      },
      async (request, reply) => {
        const runId = request.params.id;
        const lastEventId = Number(request.headers["last-event-id"] ?? Number.NaN);
        const after =
          Number.isInteger(lastEventId) && lastEventId > request.query.after
            ? lastEventId
            : request.query.after;
        const backlog = facade.eventsSince(runId, after);
        reply.hijack();
        const raw = reply.raw;
        raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        let lastSeq = after;
        const send = (seq: number, data: unknown): void => {
          if (seq <= lastSeq) return;
          lastSeq = seq;
          raw.write(`id: ${seq}\nevent: run-event\ndata: ${JSON.stringify(data)}\n\n`);
        };
        for (const stored of backlog) send(stored.seq, stored.event);
        const unsubscribe = facade.subscribeEvents((stored) => {
          if (stored.event.runId === runId) send(stored.seq, stored.event);
        });
        const heartbeat = setInterval(() => raw.write(": ping\n\n"), options.heartbeatMs ?? 15_000);
        request.raw.on("close", () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
      },
    );

    api.post(
      "/api/runs/:id/messages",
      {
        schema: {
          params: idParams,
          body: chatMessageRequestSchema,
          response: { 200: chatMessageResponseSchema },
        },
      },
      async (request) => ({
        answer: await facade.sendMessage(request.params.id, request.body.text, "dashboard"),
      }),
    );

    api.get("/api/runs/:id/rca.md", { schema: { params: idParams } }, async (request, reply) =>
      reply.type("text/markdown; charset=utf-8").send(facade.rcaMarkdown(request.params.id)),
    );

    api.post(
      "/api/runs/:id/sandbox",
      { schema: { params: idParams, body: sandboxChoiceRequestSchema } },
      async (request, reply) => {
        await facade.chooseSandbox(request.params.id, request.body.enabled, "dashboard");
        await reply.code(204).send();
      },
    );

    // ----------------------------------------------------------- settings
    api.get("/api/settings", { schema: { response: { 200: appSettingsSchema } } }, () =>
      facade.getSettings(),
    );
    api.put(
      "/api/settings",
      { schema: { body: appSettingsSchema, response: { 200: appSettingsSchema } } },
      async (request) => facade.saveSettings(request.body, "dashboard"),
    );

    // ----------------------------------------------------------- approvals
    api.get(
      "/api/approvals",
      {
        schema: {
          querystring: z.strictObject({
            status: z.enum(["pending", "approved", "denied", "expired"]).optional(),
          }),
          response: { 200: z.array(approvalDtoSchema) },
        },
      },
      (request) => facade.listApprovals(request.query.status),
    );

    api.post(
      "/api/approvals/:id/decision",
      { schema: { params: idParams, body: decisionRequestSchema, response: { 200: approvalDtoSchema } } },
      async (request) => facade.decideApproval(request.params.id, request.body, "dashboard"),
    );
    done();
  });

  // ------------------------------------------------------------- internal (approval bridge)
  app.post(
    "/internal/permission",
    {
      schema: {
        body: permissionPromptSchema,
        headers: z.looseObject({ "x-dbg-session": z.string().min(1) }),
      },
      preHandler: runGuards([new LoopbackOnlyGuard()]),
    },
    async (request) => facade.permissionPrompt(request.headers["x-dbg-session"], request.body),
  );

  const sessionHeader = z.looseObject({ "x-dbg-session": z.string().min(1) });
  app.post(
    "/internal/ask-lead",
    {
      schema: { body: z.strictObject({ question: z.string().min(1).max(2000) }), headers: sessionHeader },
      preHandler: runGuards([new LoopbackOnlyGuard()]),
    },
    async (request) => ({
      answer: await facade.askLead(request.headers["x-dbg-session"], request.body.question),
    }),
  );

  app.post(
    "/internal/lead-messages",
    { schema: { headers: sessionHeader }, preHandler: runGuards([new LoopbackOnlyGuard()]) },
    (request) => ({ messages: facade.leadMessages(request.headers["x-dbg-session"]) }),
  );

  const webRoot = options.webRoot;
  if (webRoot && existsSync(webRoot)) {
    void app.register(fastifyStatic, { root: webRoot, prefix: "/", index: ["index.html"] });
    // App routes (no file extension) get the SPA shell; a missing file, API or internal path is a real 404.
    app.setNotFoundHandler(async (request, reply) => {
      const path = request.url.split("?")[0] ?? "";
      if (
        request.method !== "GET" ||
        path.startsWith("/api/") ||
        path.startsWith("/internal/") ||
        /\.[a-z0-9]+$/i.test(path)
      ) {
        await reply.code(404).send({ error: "Not found", code: "NOT_FOUND" });
        return;
      }
      await reply.sendFile("index.html");
    });
  }

  return app;
};
