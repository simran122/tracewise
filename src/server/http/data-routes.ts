import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../../shared/constants.js";
import {
  DATA_SOURCE_SCOPES,
  connectionTestResultSchema,
  dataSourceDtoSchema,
  pinHostKeyRequestSchema,
  saveCredentialRequestSchema,
  saveDataSourceRequestSchema,
  savedApiDocsSchema,
} from "../../shared/schemas/data-source.js";
import { kmsKeyStatusSchema, saveKmsKeyRequestSchema } from "../../shared/schemas/kms.js";
import type { CommandBus } from "../application/command-bus.js";
import type { ApiDocs } from "../data/api-docs.js";
import type { DataSourceService } from "../data/data-source-service.js";
import {
  ClearCredentialCommand,
  PinHostKeyCommand,
  RemoveDataSourceCommand,
  SaveCredentialCommand,
} from "../data/data-source-commands.js";
import { ClearKmsKeyCommand, SaveKmsKeyCommand } from "../data/kms-commands.js";
import type { KmsService } from "../data/kms.js";
import type { DataToolService } from "../data/data-tools.js";
import type { ConnectionTester } from "../data/connection-tester.js";
import type { PermissionSessionRegistry } from "../permissions/permission-sessions.js";

/** `environment` is an environment, or "project" for sources every environment uses (APIs). */
const envParams = z.strictObject({ projectId: z.string().min(1), environment: z.enum(DATA_SOURCE_SCOPES) });
const sourceParams = envParams.extend({ id: z.string().min(1) });
const credentialParams = sourceParams.extend({ field: z.string().min(1).max(40) });

const kmsParams = z.strictObject({
  projectId: z.string().min(1),
  environment: z.enum(ENVIRONMENT_KINDS),
});

/** Dashboard routes (inside the signed-in API). Credentials are write-only: no route returns a value. */
export const registerDataSourceRoutes = (
  api: FastifyInstance,
  sources: DataSourceService,
  commands: CommandBus,
  tester: ConnectionTester,
  kms: KmsService,
  apiDocs: ApiDocs,
): void => {
  const typed = api.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/api/api-docs",
    { schema: { response: { 200: z.array(savedApiDocsSchema) } } },
    () => apiDocs.list(),
  );
  typed.delete(
    "/api/api-docs/:provider",
    { schema: { params: z.strictObject({ provider: z.string().min(1) }) } },
    (request, reply) => {
      apiDocs.forget(request.params.provider);
      return reply.code(204).send();
    },
  );

  typed.get(
    "/api/projects/:projectId/data-sources",
    {
      schema: {
        params: z.strictObject({ projectId: z.string().min(1) }),
        response: { 200: z.array(dataSourceDtoSchema) },
      },
    },
    (request) => sources.list(request.params.projectId),
  );

  typed.post(
    "/api/projects/:projectId/environments/:environment/data-sources",
    {
      schema: {
        params: envParams,
        body: saveDataSourceRequestSchema,
        response: { 201: dataSourceDtoSchema },
      },
    },
    async (request, reply) =>
      reply
        .code(201)
        .send(sources.create(request.params.projectId, request.params.environment, request.body)),
  );

  typed.put(
    "/api/projects/:projectId/environments/:environment/data-sources/:id",
    {
      schema: {
        params: sourceParams,
        body: saveDataSourceRequestSchema,
        response: { 200: dataSourceDtoSchema },
      },
    },
    (request) =>
      sources.update(request.params.projectId, request.params.environment, request.params.id, request.body),
  );

  typed.delete(
    "/api/projects/:projectId/environments/:environment/data-sources/:id",
    { schema: { params: sourceParams } },
    async (request, reply) => {
      await commands.execute(new RemoveDataSourceCommand(sources, request.params), "dashboard");
      return reply.code(204).send();
    },
  );

  typed.post(
    "/api/projects/:projectId/environments/:environment/data-sources/:id/test",
    { schema: { params: sourceParams, response: { 200: connectionTestResultSchema } } },
    async (request) => {
      const { warnings, ...result } = await tester.test(
        request.params.projectId,
        request.params.environment,
        request.params.id,
      );
      return { ...result, warnings: [...warnings] };
    },
  );

  typed.put(
    "/api/projects/:projectId/environments/:environment/data-sources/:id/host-key",
    {
      schema: { params: sourceParams, body: pinHostKeyRequestSchema, response: { 200: dataSourceDtoSchema } },
    },
    (request) =>
      commands.execute(new PinHostKeyCommand(sources, request.params, request.body.fingerprint), "dashboard"),
  );

  typed.put(
    "/api/projects/:projectId/environments/:environment/data-sources/:id/credentials/:field",
    {
      schema: {
        params: credentialParams,
        body: saveCredentialRequestSchema,
        response: { 200: dataSourceDtoSchema },
      },
    },
    async (request) => {
      const { field, ...ref } = request.params;
      return commands.execute(
        new SaveCredentialCommand(sources, ref, field, request.body.value),
        "dashboard",
      );
    },
  );

  typed.delete(
    "/api/projects/:projectId/environments/:environment/data-sources/:id/credentials/:field",
    { schema: { params: credentialParams, response: { 200: dataSourceDtoSchema } } },
    async (request) => {
      const { field, ...ref } = request.params;
      return commands.execute(new ClearCredentialCommand(sources, ref, field), "dashboard");
    },
  );

  typed.get(
    "/api/projects/:projectId/environments/:environment/kms-key",
    { schema: { params: kmsParams, response: { 200: kmsKeyStatusSchema } } },
    (request) => kms.status(request.params.projectId, request.params.environment),
  );

  typed.put(
    "/api/projects/:projectId/environments/:environment/kms-key",
    {
      schema: {
        params: kmsParams,
        body: saveKmsKeyRequestSchema,
        response: { 200: kmsKeyStatusSchema },
      },
    },
    (request) =>
      commands.execute(
        new SaveKmsKeyCommand(kms, request.params.projectId, request.params.environment, request.body.value),
        "dashboard",
      ),
  );

  typed.delete(
    "/api/projects/:projectId/environments/:environment/kms-key",
    { schema: { params: kmsParams, response: { 200: kmsKeyStatusSchema } } },
    (request) =>
      commands.execute(
        new ClearKmsKeyCommand(kms, request.params.projectId, request.params.environment),
        "dashboard",
      ),
  );
};

const sessionHeader = z.looseObject({ "x-dbg-session": z.string().min(1) });

/** Internal routes for the `dbg-data` bridge: loopback only, scoped by the session token to one run. */
export const registerDataToolRoutes = (
  app: FastifyInstance,
  tools: DataToolService,
  sessions: PermissionSessionRegistry,
  loopbackOnly: preHandlerAsyncHookHandler,
): void => {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    "/internal/data/tools",
    { schema: { headers: sessionHeader }, preHandler: loopbackOnly },
    (request) => {
      const context = sessions.resolve(request.headers["x-dbg-session"]);
      return {
        tools: context
          ? tools.describe({ projectId: context.projectId, environment: context.environment.kind })
          : [],
      };
    },
  );

  typed.post(
    "/internal/data/call",
    {
      schema: {
        headers: sessionHeader,
        body: z.strictObject({ name: z.string().min(1).max(100), arguments: z.unknown().optional() }),
      },
      preHandler: loopbackOnly,
    },
    async (request) => {
      const context = sessions.resolve(request.headers["x-dbg-session"]);
      if (!context) return { text: "Unknown session.", isError: true };
      return tools.call(request.body.name, request.body.arguments, {
        runId: context.runId,
        projectId: context.projectId,
        environment: context.environment.kind,
        source: context.source,
      });
    },
  );
};
