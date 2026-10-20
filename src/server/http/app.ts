import Fastify, { type FastifyInstance } from "fastify";
import {
  type ZodTypeProvider,
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { z } from "zod";
import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import { appSettingsSchema } from "../../shared/schemas/settings.js";
import {
  approvalDtoSchema,
  chatMessageRequestSchema,
  sandboxChoiceRequestSchema,
  fixPreviewSchema,
  changeModeRequestSchema,
  healthNoticeSchema,
  jiraRunPrepSchema,
  runListQuerySchema,
  decisionRequestSchema,
  type ErrorResponse,
  permissionPromptSchema,
  runDetailSchema,
  runSummarySchema,
  startRunRequestSchema,
} from "../../shared/schemas/api.js";
import { projectSchema } from "../../shared/schemas/project.js";
import { addCredentialSchema, projectCredentialSchema } from "../../shared/schemas/credential.js";
import {
  jiraConnectionSchema,
  jiraOAuthCallbackQuerySchema,
  jiraTicketSummarySchema,
} from "../../shared/schemas/jira.js";
import { jiraDraftRequestSchema } from "../../shared/schemas/jira-actions.js";
import { sourceCheckRequestSchema } from "../../shared/schemas/source-health.js";
import { JIRA_OAUTH_CALLBACK_PATH } from "../integrations/atlassian-oauth.js";
import { oauthResultPage } from "./oauth-page.js";
import { bitbucketStatusSchema, saveBitbucketTokenSchema } from "../../shared/schemas/bitbucket.js";
import type { DebugAgentFacade } from "../application/debug-agent-facade.js";
import { DomainError, TooManyAttemptsError, ValidationError, errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { AuthService } from "../auth/auth-service.js";
import { registerAccountRoutes, registerPublicAuthRoutes } from "./auth-routes.js";
import { registerDataSourceRoutes, registerDataToolRoutes } from "./data-routes.js";
import { registerSshKeyRoutes } from "./ssh-key-routes.js";
import { registerSkillRoutes } from "./skill-routes.js";
import type { SkillCatalog } from "../skills/skill-catalog.js";
import type { ClaudeAuthMonitor } from "../claude/claude-auth.js";
import type { LiveDrafts } from "../application/live-drafts.js";
import { claudeStatusSchema } from "../../shared/schemas/claude.js";
import type { SshKeyService } from "../ssh/ssh-keys.js";
import type { CommandBus } from "../application/command-bus.js";
import type { DataSourceService } from "../data/data-source-service.js";
import type { DataToolService } from "../data/data-tools.js";
import type { ConnectionTester } from "../data/connection-tester.js";
import type { KmsService } from "../data/kms.js";
import type { ApiDocs } from "../data/api-docs.js";
import type { PermissionSessionRegistry } from "../permissions/permission-sessions.js";
import { openEventStream } from "./sse.js";
import type { MemoryCatalog } from "../memory/fix-memory.js";
import { memoryPageSchema, memoryQuerySchema } from "../../shared/schemas/memory.js";
import { APPROVAL_KINDS, type RunEventDto } from "../../shared/schemas/events.js";
import { stopAgentRequestSchema } from "../../shared/schemas/lead.js";
import { LoopbackOnlyGuard, OriginGuard, SessionGuard, runGuards } from "./guards.js";

export interface HttpOptions {
  readonly facade: DebugAgentFacade;
  readonly auth: AuthService;
  /** Fix memory: past RCAs per project. */
  readonly memory: MemoryCatalog;
  /** Settings → SSH keys. */
  readonly sshKeys: SshKeyService;
  readonly skills: SkillCatalog;
  /** Claude Code's sign-in, shown in the dashboard (PLAN §10b). */
  readonly claude: ClaudeAuthMonitor;
  /** Agent text still being written: sent on each run's stream as `draft`, never stored. */
  readonly drafts: LiveDrafts;
  readonly data: {
    readonly sources: DataSourceService;
    readonly tools: DataToolService;
    readonly tester: ConnectionTester;
    readonly sessions: PermissionSessionRegistry;
    readonly commands: CommandBus;
    readonly kms: KmsService;
    readonly apiDocs: ApiDocs;
  };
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
  CLAUDE_UNAVAILABLE: 503,
  ATLASSIAN_UNAVAILABLE: 503,
  JIRA_ACTION_FAILED: 502,
  SKILL_SOURCE_FAILED: 502,
  SKILL_SOURCE_LIMIT: 429,
};

/** Refusals that are routine, not problems: a signed-out tab polling the API. */
const QUIET_REJECTIONS: ReadonlySet<string> = new Set(["UNAUTHENTICATED"]);

interface Rejection {
  readonly status: number;
  readonly body: ErrorResponse;
}

/** The answer for an expected failure (domain or input validation); null for a bug (500). */
const rejectionOf = (error: Error): Rejection | null => {
  if (error instanceof DomainError) {
    const fields =
      error instanceof ValidationError && Object.keys(error.fields).length > 0
        ? { fields: error.fields }
        : {};
    return {
      status: STATUS_BY_CODE[error.code] ?? 500,
      body: { error: error.message, code: error.code, ...fields },
    };
  }
  if (hasZodFastifySchemaValidationErrors(error)) {
    // Plain messages by input ("name": "Give it a name"), not Fastify's "body/name …" text.
    const fields = Object.fromEntries(
      error.validation.map((issue) => [
        issue.instancePath.replace(/^\//, "").replaceAll("/", "."),
        issue.message ?? "Check this field.",
      ]),
    );
    return {
      status: 400,
      body: { error: error.validation[0]?.message ?? "Invalid request", code: "VALIDATION_FAILED", fields },
    };
  }
  if ((error as { validation?: unknown }).validation !== undefined) {
    return { status: 400, body: { error: error.message, code: "VALIDATION_FAILED" } };
  }
  return null;
};

const idParams = z.strictObject({ id: z.string().min(1) });

/** Event types that change what the run lists, overview and approvals inbox show. */
const LIST_CHANGES: ReadonlySet<RunEventDto["type"]> = new Set([
  "status",
  "rcaReady",
  "runFailed",
  "approvalRequested",
  "approvalResolved",
  "jiraActionFinished",
  "investigationStarted",
  "investigationCompleted",
  "investigationFailed",
  "fixStarted",
  "fixFinished",
  "titled",
]);

export const buildHttpApp = (options: HttpOptions): FastifyInstance => {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const { facade } = options;
  const app = Fastify({ logger: false, bodyLimit: 1_048_576 }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    // A route may set a stricter policy of its own (the OAuth result page); every other response gets this one.
    if (!reply.hasHeader("content-security-policy"))
      reply.header("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  });

  app.setErrorHandler(async (thrown, request, reply) => {
    const error = thrown instanceof Error ? thrown : new Error(String(thrown));
    if (error instanceof TooManyAttemptsError) reply.header("retry-after", String(error.retryAfterSeconds));
    const rejection = rejectionOf(error);
    if (!rejection) {
      options.logger.error("Unhandled HTTP error", { error: error.message });
      await reply.code(500).send({ error: "Internal error", code: "INTERNAL" });
      return;
    }
    // One place for every refusal (schema, domain checks before a command, the command itself), so a request
    // the user saw fail is in server.log too. Route pattern only: query strings can carry OAuth codes.
    if (!QUIET_REJECTIONS.has(rejection.body.code)) {
      options.logger.warn("Request rejected", {
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        status: rejection.status,
        code: rejection.body.code,
        error: rejection.body.error,
      });
    }
    await reply.code(rejection.status).send(rejection.body);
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

    api.get("/api/health-notices", { schema: { response: { 200: z.array(healthNoticeSchema) } } }, () =>
      facade.healthNotices(),
    );
    api.post(
      "/api/health-notices/:id/dismiss",
      { schema: { params: z.strictObject({ id: z.coerce.number().int() }) } },
      (request, reply) => {
        facade.dismissHealthNotice(request.params.id);
        return reply.code(204).send();
      },
    );

    api.post("/api/self-heal", { schema: { response: { 201: runSummarySchema } } }, async (_request, reply) =>
      reply.code(201).send(await facade.startSelfHeal("dashboard")),
    );
    api.post("/api/self-heal/restart", async (_request, reply) => {
      await facade.restartForSelfHeal("dashboard");
      return reply.code(202).send();
    });
    registerAccountRoutes(plugin, options.auth);
    registerDataSourceRoutes(
      plugin,
      options.data.sources,
      options.data.commands,
      options.data.tester,
      options.data.kms,
      options.data.apiDocs,
    );
    registerSshKeyRoutes(plugin, options.sshKeys, options.data.commands);
    registerSkillRoutes(plugin, options.skills, options.data.commands);

    api.get(
      "/api/memory",
      { schema: { querystring: memoryQuerySchema, response: { 200: memoryPageSchema } } },
      (request) => options.memory.browse(request.query),
    );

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
    api.delete("/api/projects/:id", { schema: { params: idParams } }, async (request, reply) => {
      await facade.deleteProject(request.params.id, "dashboard");
      return reply.code(204).send();
    });

    // ------------------------------------------------- app credentials (per project + env)
    api.get(
      "/api/projects/:id/credentials",
      { schema: { params: idParams, response: { 200: z.array(projectCredentialSchema) } } },
      (request) => facade.listCredentials(request.params.id),
    );
    api.post(
      "/api/projects/:id/credentials",
      { schema: { params: idParams, body: addCredentialSchema, response: { 201: projectCredentialSchema } } },
      async (request, reply) =>
        reply.code(201).send(await facade.addCredential(request.params.id, request.body, "dashboard")),
    );
    const credentialParams = z.strictObject({ id: z.string().min(1), credId: z.string().min(1).max(128) });
    api.delete(
      "/api/projects/:id/credentials/:credId",
      { schema: { params: credentialParams } },
      async (request, reply) => {
        await facade.removeCredential(request.params.id, request.params.credId, "dashboard");
        return reply.code(204).send();
      },
    );
    api.delete(
      "/api/projects/:id/credentials/:credId/login",
      { schema: { params: credentialParams, response: { 200: projectCredentialSchema } } },
      (request) => facade.clearLoginRecipe(request.params.id, request.params.credId, "dashboard"),
    );

    // ----------------------------------------------------------- jira
    api.get(
      "/api/jira/my-work",
      {
        schema: {
          querystring: z.strictObject({ project: z.string().optional() }),
          response: { 200: z.array(jiraTicketSummarySchema) },
        },
      },
      (request) => facade.jiraMyWork(request.query.project),
    );

    api.get(
      "/api/jira/tickets/:key/prepare",
      { schema: { params: z.strictObject({ key: z.string() }), response: { 200: jiraRunPrepSchema } } },
      (request) => facade.jiraPrepareRun(request.params.key),
    );

    // ----------------------------------------------------------- jira login (Tracewise's own, read-only)
    api.get("/api/jira/connection", { schema: { response: { 200: jiraConnectionSchema } } }, () =>
      facade.jiraConnection(),
    );
    // The server opens Atlassian's consent page in your browser; the result arrives as a `jira` app event.
    api.post("/api/jira/connect", async (_request, reply) => {
      await facade.connectJira("dashboard");
      return reply.code(202).send();
    });
    api.delete("/api/jira/connection", async (_request, reply) => {
      await facade.disconnectJira("dashboard");
      return reply.code(204).send();
    });

    // ----------------------------------------------------------- bitbucket
    api.get("/api/bitbucket", { schema: { response: { 200: bitbucketStatusSchema } } }, () =>
      facade.bitbucketStatus(),
    );
    api.put("/api/bitbucket", { schema: { body: saveBitbucketTokenSchema } }, async (request, reply) => {
      await facade.saveBitbucketToken(request.body.token, "dashboard");
      return reply.code(204).send();
    });
    api.delete("/api/bitbucket", async (_request, reply) => {
      await facade.removeBitbucketToken("dashboard");
      return reply.code(204).send();
    });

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

    // One agent of a live run: "Report now" (wrapUp) or "Stop"; the run and its other agents go on.
    api.post(
      "/api/runs/:id/agents/:repoId/stop",
      {
        schema: {
          params: z.strictObject({ id: z.string().min(1), repoId: z.string().min(1) }),
          body: stopAgentRequestSchema,
        },
      },
      async (request, reply) => {
        await facade.stopAgent(request.params.id, request.params.repoId, request.body.how, "dashboard");
        return reply.code(202).send();
      },
    );

    api.delete("/api/runs/:id", { schema: { params: idParams } }, async (request, reply) => {
      await facade.deleteRun(request.params.id, "dashboard");
      return reply.code(204).send();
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
        let unsubscribe = (): void => undefined;
        const stream = openEventStream(request, reply, heartbeatMs, () => {
          unsubscribe();
        });
        let lastSeq = after;
        const send = (seq: number, data: unknown): void => {
          if (seq <= lastSeq) return;
          lastSeq = seq;
          stream.send("run-event", data, seq);
        };
        for (const stored of backlog) send(stored.seq, stored.event);
        const stopEvents = facade.subscribeEvents((stored) => {
          if (stored.event.runId === runId) send(stored.seq, stored.event);
        });
        // No id: a draft is never replayed, the finished message is.
        const stopDrafts = options.drafts.subscribe((draft) => {
          if (draft.runId === runId) stream.send("draft", draft);
        });
        unsubscribe = () => {
          stopEvents();
          stopDrafts();
        };
      },
    );

    // One app-wide stream: "this run changed / an approval appeared", so lists refresh on push instead of polling.
    api.get("/api/events", (request, reply) => {
      let unsubscribe = (): void => undefined;
      const stream = openEventStream(request, reply, heartbeatMs, () => {
        unsubscribe();
      });
      stream.send("ready", {});
      const stopEvents = facade.subscribeEvents((stored) => {
        if (LIST_CHANGES.has(stored.event.type))
          stream.send("change", { runId: stored.event.runId, type: stored.event.type });
      });
      const stopClaude = options.claude.subscribe((status) => {
        stream.send("claude", status);
      });
      const stopJira = facade.subscribeJiraConnection((status) => {
        stream.send("jira", status);
      });
      unsubscribe = () => {
        stopEvents();
        stopClaude();
        stopJira();
      };
    });

    api.get("/api/claude", { schema: { response: { 200: claudeStatusSchema } } }, () =>
      options.claude.current(),
    );
    api.post("/api/claude/check", { schema: { response: { 200: claudeStatusSchema } } }, () =>
      options.claude.check(),
    );

    // Taken at once (202); the Lead's answer streams over the run's event stream.
    api.post(
      "/api/runs/:id/messages",
      { schema: { params: idParams, body: chatMessageRequestSchema } },
      async (request, reply) => {
        await facade.sendMessage(request.params.id, request.body.text, "dashboard");
        await reply.code(202).send();
      },
    );

    api.post("/api/runs/:id/messages/stop", { schema: { params: idParams } }, async (request, reply) => {
      facade.stopMessage(request.params.id);
      await reply.code(204).send();
    });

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

    api.post(
      "/api/runs/:id/sources",
      { schema: { params: idParams, body: sourceCheckRequestSchema } },
      async (request, reply) => {
        await facade.answerSourceCheck(request.params.id, request.body.action, "dashboard");
        await reply.code(204).send();
      },
    );

    api.get(
      "/api/runs/:id/fix",
      { schema: { params: idParams, response: { 200: fixPreviewSchema } } },
      async (request) => facade.fixPreview(request.params.id),
    );

    api.post(
      "/api/runs/:id/fix",
      { schema: { params: idParams, response: { 202: runSummarySchema } } },
      async (request, reply) => reply.code(202).send(await facade.fixRun(request.params.id, "dashboard")),
    );

    // "Draft to Jira" on the RCA tab: a comment draft that waits for your Approve.
    api.post(
      "/api/runs/:id/jira-drafts",
      { schema: { params: idParams, body: jiraDraftRequestSchema, response: { 200: approvalDtoSchema } } },
      async (request) => facade.draftJiraComment(request.params.id, request.body, "dashboard"),
    );

    api.post(
      "/api/runs/:id/mode",
      { schema: { params: idParams, body: changeModeRequestSchema, response: { 200: runSummarySchema } } },
      (request) => facade.changeMode(request.params.id, request.body.mode, "dashboard"),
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
            /** Comma-separated kinds, e.g. `jiraComment,jiraTransition`. */
            kinds: z
              .string()
              .transform((value) => value.split(",").filter(Boolean))
              .pipe(z.array(z.enum(APPROVAL_KINDS)).min(1))
              .optional(),
          }),
          response: { 200: z.array(approvalDtoSchema) },
        },
      },
      (request) => facade.listApprovals(request.query.status, request.query.kinds),
    );
    // Send again on a Jira update that failed (PLAN §9.3): only ever on this click.
    api.post(
      "/api/approvals/:id/send",
      { schema: { params: idParams, response: { 200: approvalDtoSchema } } },
      async (request) => facade.sendJiraAgain(request.params.id, "dashboard"),
    );

    api.post(
      "/api/approvals/:id/decision",
      { schema: { params: idParams, body: decisionRequestSchema, response: { 200: approvalDtoSchema } } },
      async (request) => facade.decideApproval(request.params.id, request.body, "dashboard"),
    );
    done();
  });

  // ------------------------------------------------------------- Atlassian OAuth callback
  // Outside the session guard: the browser Atlassian sends back may not carry the dashboard's cookie. The single-use
  // `state` (plus PKCE) is what proves the flow is yours; the page never shows a code or a token.
  app.get(
    JIRA_OAUTH_CALLBACK_PATH,
    { schema: { querystring: jiraOAuthCallbackQuerySchema } },
    async (request, reply) => {
      const failure = await facade.completeJiraLogin(request.query).then(
        () => null,
        (error: unknown) => errorMessage(error),
      );
      const page = oauthResultPage(failure);
      return reply
        .code(failure === null ? 200 : 400)
        .header("content-security-policy", page.contentSecurityPolicy)
        .header("cache-control", "no-store")
        .type("text/html; charset=utf-8")
        .send(page.html);
    },
  );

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

  registerDataToolRoutes(
    app,
    options.data.tools,
    options.data.sessions,
    runGuards([new LoopbackOnlyGuard()]),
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

  // The Lead's `rca_propose_revision`: the body is checked by the facade, so the Lead hears what to fix.
  app.post(
    "/internal/rca-revision",
    {
      schema: { body: z.strictObject({ revision: z.unknown() }), headers: sessionHeader },
      preHandler: runGuards([new LoopbackOnlyGuard()]),
    },
    (request) => ({
      message: facade.proposeRcaRevision(request.headers["x-dbg-session"], request.body.revision),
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
