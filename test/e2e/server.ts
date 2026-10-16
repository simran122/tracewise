import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServerContainer } from "../../src/server/container.js";
import { FakeClaudeLauncher, type PromptDecision } from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";

/**
 * The real server + built dashboard, with the scripted fake Claude CLI instead of the subscription.
 * Fresh data directory per start; fixed token so the browser tests can sign in.
 */
export const E2E_PORT = 4319;
export const E2E_TOKEN = "e2e-token";

const launcher = new FakeClaudeLauncher(sampleShopBehaviour);
const server = createServerContainer({
  env: {
    DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-e2e-")),
    DEBUG_AGENT_PORT: String(E2E_PORT),
    DEBUG_AGENT_LOG_LEVEL: "error",
    PATH: process.env["PATH"],
  },
  logSink: { write: (line) => process.stderr.write(line) },
  launcher,
  bootToken: E2E_TOKEN,
});

const post = async <T>(url: string, token: string, payload: object): Promise<T> =>
  (await server.http.inject({ method: "POST", url, headers: { "x-dbg-session": token }, payload })).json<T>();

launcher.attach(
  (token, toolName, input) =>
    post<PromptDecision>("/internal/permission", token, { toolName, input, toolUseId: null }),
  {
    ask: async (token, question) =>
      (await post<{ answer: string }>("/internal/ask-lead", token, { question })).answer,
    messages: async (token) =>
      (await post<{ messages: string[] }>("/internal/lead-messages", token, {})).messages,
  },
);

await server.http.inject({
  method: "PUT",
  url: `/api/projects/${sampleShopProject.id}`,
  headers: { authorization: `Bearer ${E2E_TOKEN}` },
  payload: sampleShopProject,
});
await server.http.listen({ host: "127.0.0.1", port: E2E_PORT });
process.stdout.write(`E2E server ready on ${E2E_PORT}\n`);
