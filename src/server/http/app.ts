import Fastify, { type FastifyInstance } from "fastify";
import { type ZodTypeProvider, serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  approvalDtoSchema,
  decisionRequestSchema,
  permissionPromptSchema,
  runDetailSchema,
  runSummarySchema,
  startRunRequestSchema,
} from "../../shared/schemas/api.js";
import { projectSchema } from "../../shared/schemas/project.js";
import type { DebugAgentFacade } from "../application/debug-agent-facade.js";
import { DomainError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { LoopbackOnlyGuard, OriginGuard, TokenGuard, runGuards, sessionCookie } from "./guards.js";

export interface HttpOptions {
  readonly facade: DebugAgentFacade;
  readonly bootToken: string;
  readonly allowedOrigins: readonly string[];
  readonly logger: Logger;
  readonly heartbeatMs?: number;
}

/** Domain error code → HTTP status (lookup map, no switch). */
const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  VALIDATION_FAILED: 400,
  NOT_FOUND: 404,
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

  // ------------------------------------------------------------- session
  const tokenGuard = new TokenGuard(options.bootToken);
  app.post(
    "/api/session",
    {
      schema: { body: z.strictObject({ token: z.string().min(1) }) },
      preHandler: runGuards([new OriginGuard(options.allowedOrigins)]),
    },
    async (request, reply) =>
      tokenGuard.matches(request.body.token)
        ? reply.header("set-cookie", sessionCookie(request.body.token)).code(204).send()
        : reply.code(401).send({ error: "Invalid access token.", code: "UNAUTHENTICATED" }),
  );

  const apiGuards = runGuards([tokenGuard, new OriginGuard(options.allowedOrigins)]);
  app.register((plugin, _opts, done) => {
    const api = plugin.withTypeProvider<ZodTypeProvider>();
    api.addHook("onRequest", apiGuards);

    api.get("/api/health", () => ({ ok: true }));

    // ----------------------------------------------------------- projects
    api.get("/api/projects", { schema: { response: { 200: z.array(projectSchema) } } }, () =>
      facade.listProjects(),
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
          querystring: z.strictObject({ projectId: z.string().optional() }),
          response: { 200: z.array(runSummarySchema) },
        },
      },
      (request) => facade.listRuns(request.query.projectId),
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
        const backlog = facade.eventsSince(runId, request.query.after);
        reply.hijack();
        const raw = reply.raw;
        raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        let lastSeq = request.query.after;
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

  return app;
};
