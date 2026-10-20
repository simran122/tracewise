import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { FakeClaudeLauncher } from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject as project } from "../support/sample-shop-run.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";

let container: ServerContainer | null = null;

const start = (lines: string[]): ServerContainer => {
  container = createServerContainer({
    env: {
      DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-home-")),
      DEBUG_AGENT_LOG_LEVEL: "warn",
      PATH: process.env["PATH"],
    },
    logSink: { write: (line) => lines.push(line) },
    launcher: new FakeClaudeLauncher(sampleShopBehaviour),
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
  });
  return container;
};

const rejections = (lines: readonly string[]): unknown[] =>
  lines
    .map((line) => JSON.parse(line) as { message?: string })
    .filter((entry) => entry.message === "Request rejected");

describe("rejected requests", () => {
  afterEach(async () => {
    await container?.http.close();
    container = null;
  });

  it("puts each bad repo path under its own field and logs the refusal once, with the route pattern", async () => {
    const lines: string[] = [];
    const server = start(lines);
    const auth = await setUpAccount(server.http);
    const missing = join(tmpdir(), "no-such-repo-for-tracewise");

    const response = await server.http.inject({
      method: "PUT",
      url: "/api/projects/sample-shop",
      headers: auth,
      payload: { ...project, repos: [project.repos[0], { ...project.repos[1], localPath: missing }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "Check the repo paths.",
      code: "VALIDATION_FAILED",
      fields: { "repos.1.localPath": "No folder at this path on this Mac." },
    });
    expect(rejections(lines)).toEqual([
      expect.objectContaining({
        level: "warn",
        method: "PUT",
        route: "/api/projects/:id",
        status: 400,
        code: "VALIDATION_FAILED",
        error: "Check the repo paths.",
      }),
    ]);
  });

  it("logs schema refusals too, but not a signed-out tab polling the API", async () => {
    const lines: string[] = [];
    const server = start(lines);
    const auth = await setUpAccount(server.http);

    const signedOut = await server.http.inject({ method: "GET", url: "/api/projects" });
    const bad = await server.http.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth,
      payload: { projectId: "sample-shop", environment: "moon", problem: "x" },
    });

    expect(signedOut.statusCode).toBe(401);
    expect(bad.statusCode).toBe(400);
    expect(rejections(lines)).toEqual([
      expect.objectContaining({ method: "POST", route: "/api/runs", status: 400, code: "VALIDATION_FAILED" }),
    ]);
  });
});
