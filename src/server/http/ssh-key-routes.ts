import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  importSshKeyRequestSchema,
  saveSshKeyRequestSchema,
  sshKeyDtoSchema,
  sshKeyFilesSchema,
} from "../../shared/schemas/ssh-key.js";
import type { CommandBus } from "../application/command-bus.js";
import { DefaultSshKeyCommand, RemoveSshKeyCommand, SaveSshKeyCommand } from "../ssh/ssh-key-commands.js";
import type { SshKeyService } from "../ssh/ssh-keys.js";

const idParams = z.strictObject({ id: z.string().min(1).max(64) });

/** Settings → SSH keys (signed-in API). Keys go in, never come back out: only name, type and fingerprint. */
export const registerSshKeyRoutes = (
  api: FastifyInstance,
  keys: SshKeyService,
  commands: CommandBus,
): void => {
  const typed = api.withTypeProvider<ZodTypeProvider>();

  typed.get("/api/ssh-keys", { schema: { response: { 200: z.array(sshKeyDtoSchema) } } }, () => keys.list());

  typed.get("/api/ssh-keys/files", { schema: { response: { 200: sshKeyFilesSchema } } }, () =>
    keys.keyFiles(),
  );

  typed.post(
    "/api/ssh-keys",
    { schema: { body: saveSshKeyRequestSchema, response: { 201: sshKeyDtoSchema } } },
    async (request, reply) =>
      reply
        .code(201)
        .send(
          await commands.execute(
            new SaveSshKeyCommand(keys, { via: "paste", body: request.body }),
            "dashboard",
          ),
        ),
  );

  typed.post(
    "/api/ssh-keys/import",
    { schema: { body: importSshKeyRequestSchema, response: { 201: sshKeyDtoSchema } } },
    async (request, reply) =>
      reply
        .code(201)
        .send(
          await commands.execute(
            new SaveSshKeyCommand(keys, { via: "import", body: request.body }),
            "dashboard",
          ),
        ),
  );

  typed.put(
    "/api/ssh-keys/:id/default",
    { schema: { params: idParams, response: { 200: sshKeyDtoSchema } } },
    (request) => commands.execute(new DefaultSshKeyCommand(keys, request.params.id), "dashboard"),
  );

  typed.delete("/api/ssh-keys/:id", { schema: { params: idParams } }, async (request, reply) => {
    await commands.execute(new RemoveSshKeyCommand(keys, request.params.id), "dashboard");
    return reply.code(204).send();
  });
};
