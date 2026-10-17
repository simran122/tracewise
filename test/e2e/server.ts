import { mkdtempSync, writeFileSync } from "node:fs";
import ssh2 from "ssh2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { createServerContainer } from "../../src/server/container.js";
import { FakeClaudeLauncher, type PromptDecision } from "../support/fake-claude.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";
import { fakeSkillSource } from "../support/fake-skills.js";

const { utils } = ssh2;

/**
 * The real server + built dashboard, with the scripted fake Claude CLI instead of the subscription.
 * Fresh data directory per start; the account exists already (TEST_USER), so tests sign in with it.
 */
export const E2E_PORT = 4319;

// A throwaway ~/.ssh with one generated key, so "Import from ~/.ssh" never reads your real keys.
const sshDir = mkdtempSync(join(tmpdir(), "dbg-e2e-ssh-"));
writeFileSync(join(sshDir, "id_e2e"), utils.generateKeyPairSync("ed25519").private);

const launcher = new FakeClaudeLauncher(sampleShopBehaviour);
const server = createServerContainer({
  env: {
    DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-e2e-")),
    DEBUG_AGENT_PORT: String(E2E_PORT),
    DEBUG_AGENT_LOG_LEVEL: "error",
    DEBUG_AGENT_SSH_DIR: sshDir,
    PATH: process.env["PATH"],
  },
  logSink: { write: (line) => process.stderr.write(line) },
  launcher,
  passwordHasher: fastPasswordHasher(),
  secrets: new MemorySecretStore(),
  // Skills from a stand-in GitHub: E2E never calls the network.
  skillSource: fakeSkillSource,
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

const signedIn = await setUpAccount(server.http);
await server.http.inject({
  method: "PUT",
  url: `/api/projects/${sampleShopProject.id}`,
  headers: signedIn,
  payload: sampleShopProject,
});
await server.http.listen({ host: "127.0.0.1", port: E2E_PORT });
process.stdout.write(`E2E server ready on ${E2E_PORT}\n`);
