import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  approveUpdateRequestSchema,
  installSkillRequestSchema,
  installedSkillSchema,
  skillReviewSchema,
  skillSearchResultSchema,
  skillSuggestionSchema,
  skillUpdateCheckSchema,
  skillUpdateReviewSchema,
  updateSkillRequestSchema,
  uploadSkillRequestSchema,
} from "../../shared/schemas/skills.js";
import type { CommandBus } from "../application/command-bus.js";
import type { SkillCatalog } from "../skills/skill-catalog.js";
import {
  ApproveSkillUpdateCommand,
  ChangeSkillCommand,
  InstallSkillCommand,
  RemoveSkillCommand,
  UploadSkillCommand,
} from "../skills/skill-commands.js";

const nameParams = z.strictObject({ name: z.string().min(1).max(64) });

/** Skills page (PLAN §10c): search trusted sources, review, install pinned, assign, update by diff. */
export const registerSkillRoutes = (
  api: FastifyInstance,
  skills: SkillCatalog,
  commands: CommandBus,
): void => {
  const typed = api.withTypeProvider<ZodTypeProvider>();

  typed.get("/api/skills", { schema: { response: { 200: z.array(installedSkillSchema) } } }, () =>
    skills.list(),
  );

  typed.get(
    "/api/skills/search",
    {
      schema: {
        querystring: z.strictObject({ q: z.string().max(200).default("") }),
        response: { 200: skillSearchResultSchema },
      },
    },
    (request) => skills.search(request.query.q),
  );

  typed.get(
    "/api/skills/review",
    {
      schema: {
        querystring: z.strictObject({ id: z.string().min(1).max(400) }),
        response: { 200: skillReviewSchema },
      },
    },
    (request) => skills.review(request.query.id),
  );

  typed.post(
    "/api/skills",
    { schema: { body: installSkillRequestSchema, response: { 201: installedSkillSchema } } },
    async (request, reply) =>
      reply
        .code(201)
        .send(await commands.execute(new InstallSkillCommand(skills, request.body), "dashboard")),
  );

  typed.post(
    "/api/skills/upload",
    {
      // A SKILL.md is up to 256 KB; JSON escaping can grow it, so the body limit leaves room.
      bodyLimit: 1024 * 1024,
      schema: { body: uploadSkillRequestSchema, response: { 201: installedSkillSchema } },
    },
    async (request, reply) =>
      reply.code(201).send(await commands.execute(new UploadSkillCommand(skills, request.body), "dashboard")),
  );

  typed.patch(
    "/api/skills/:name",
    {
      schema: { params: nameParams, body: updateSkillRequestSchema, response: { 200: installedSkillSchema } },
    },
    (request) =>
      commands.execute(new ChangeSkillCommand(skills, request.params.name, request.body), "dashboard"),
  );

  typed.delete("/api/skills/:name", { schema: { params: nameParams } }, async (request, reply) => {
    await commands.execute(new RemoveSkillCommand(skills, request.params.name), "dashboard");
    return reply.code(204).send();
  });

  typed.post(
    "/api/skills/check-updates",
    { schema: { response: { 200: skillUpdateCheckSchema } } },
    () => skills.checkUpdates(),
  );

  typed.get(
    "/api/skills/:name/update",
    { schema: { params: nameParams, response: { 200: skillUpdateReviewSchema } } },
    (request) => skills.updateReview(request.params.name),
  );

  typed.post(
    "/api/skills/:name/update",
    {
      schema: {
        params: nameParams,
        body: approveUpdateRequestSchema,
        response: { 200: installedSkillSchema },
      },
    },
    (request) =>
      commands.execute(
        new ApproveSkillUpdateCommand(skills, request.params.name, request.body.toSha),
        "dashboard",
      ),
  );

  typed.get("/api/skill-suggestions", { schema: { response: { 200: z.array(skillSuggestionSchema) } } }, () =>
    skills.suggestions(),
  );

  typed.delete(
    "/api/skill-suggestions/:id",
    { schema: { params: z.strictObject({ id: z.coerce.number().int().min(1) }) } },
    async (request, reply) => {
      skills.dismissSuggestion(request.params.id);
      return reply.code(204).send();
    },
  );
};
