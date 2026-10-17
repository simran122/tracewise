import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  installedSkillSchema,
  skillReviewSchema,
  skillSearchResultSchema,
  skillUpdateReviewSchema,
} from "../../src/shared/schemas/skills.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import type { SkillSourceAdapter } from "../../src/server/skills/github-skill-source.js";
import { FakeClaudeLauncher } from "../support/fake-claude.js";
import { sampleShopBehaviour } from "../support/sample-shop-run.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";

const V1 = "1".repeat(40);
const V2 = "2".repeat(40);
const head = { sha: V1 };

const source: SkillSourceAdapter = {
  listing: (name) =>
    Promise.resolve({
      source: name,
      commitSha: head.sha,
      stars: 7,
      updatedAt: null,
      skills: [{ path: "skills/debugging", name: "systematic-debugging", description: "Root cause first." }],
    }),
  files: (_s, sha) =>
    Promise.resolve([
      {
        path: "SKILL.md",
        content: Buffer.from(
          `---\nname: systematic-debugging\ndescription: Root cause first.\n---\n${sha}\n`,
        ),
        executable: false,
      },
    ]),
  folderId: (_s, sha) => Promise.resolve(`folder-${sha.slice(0, 1)}`),
  diff: () => Promise.resolve("-v1\n+v2\n"),
};

let container: ServerContainer | null = null;
afterEach(async () => {
  await container?.http.close();
  container = null;
  head.sha = V1;
});

const start = async () => {
  const server = createServerContainer({
    env: { DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-home-")), DEBUG_AGENT_LOG_LEVEL: "error" },
    logSink: { write: () => undefined },
    launcher: new FakeClaudeLauncher(sampleShopBehaviour),
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
    skillSource: source,
  });
  container = server;
  const auth = await setUpAccount(server.http);
  /** Calls the API and checks the response against its schema (an empty 204 body is null). */
  const call = async <S extends z.ZodType>(
    schema: S,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    payload?: object,
  ): Promise<{ status: number; body: z.infer<S> | null }> => {
    const response = await server.http.inject({
      method,
      url,
      headers: auth,
      ...(payload ? { payload } : {}),
    });
    return { status: response.statusCode, body: response.body ? schema.parse(response.json()) : null };
  };
  return { server, call };
};

describe("Skills API", () => {
  it("search → review → install pinned → assign → update by diff, each change audited", async () => {
    const { server, call } = await start();
    const found = await call(skillSearchResultSchema, "GET", "/api/skills/search?q=root");
    expect(found.body?.candidates.map((c) => c.id)).toEqual([
      "anthropics/skills:skills/debugging",
      "obra/superpowers:skills/debugging",
    ]);

    const id = "obra/superpowers:skills/debugging";
    const review = await call(skillReviewSchema, "GET", `/api/skills/review?id=${encodeURIComponent(id)}`);
    expect(review.body).toMatchObject({ commitSha: V1, hasScripts: false });

    const installed = await call(installedSkillSchema, "POST", "/api/skills", {
      id,
      commitSha: V1,
      agents: "all",
    });
    expect(installed.status).toBe(201);
    // A second source offering the same name can't take it over.
    const clash = await call(z.object({ code: z.string() }).loose(), "POST", "/api/skills", {
      id: "anthropics/skills:skills/debugging",
      commitSha: V1,
      agents: "all",
    });
    expect(clash.body?.code).toBe("CONFLICT");

    const assigned = await call(installedSkillSchema, "PATCH", "/api/skills/systematic-debugging", {
      agents: ["dbg-frontend-debugger"],
    });
    expect(assigned.body?.agents).toEqual(["dbg-frontend-debugger"]);

    head.sha = V2;
    const checked = await call(z.array(installedSkillSchema), "POST", "/api/skills/check-updates");
    expect(checked.body?.[0]?.update?.commitSha).toBe(V2);
    const diff = await call(skillUpdateReviewSchema, "GET", "/api/skills/systematic-debugging/update");
    expect(diff.body).toMatchObject({ fromSha: V1, toSha: V2, diff: "-v1\n+v2\n" });
    const updated = await call(installedSkillSchema, "POST", "/api/skills/systematic-debugging/update", {
      toSha: V2,
    });
    expect(updated.body).toMatchObject({ commitSha: V2, agents: ["dbg-frontend-debugger"], update: null });

    expect((await call(z.unknown(), "DELETE", "/api/skills/systematic-debugging")).status).toBe(204);
    expect((await call(z.array(installedSkillSchema), "GET", "/api/skills")).body).toEqual([]);

    const audited = server.database
      .all(
        "SELECT command FROM audit_log WHERE command LIKE 'skill.%' ORDER BY id",
        z.object({ command: z.string() }),
        {},
      )
      .map((row) => row.command);
    expect(audited).toEqual([
      "skill.install",
      "skill.install",
      "skill.change",
      "skill.update",
      "skill.remove",
    ]);
  });

  it("refuses to install from a source that isn't trusted in Settings", async () => {
    const { call } = await start();
    const untrusted = await call(z.object({ code: z.string() }).loose(), "POST", "/api/skills", {
      id: "evil/repo:skills/debugging",
      commitSha: V1,
      agents: "all",
    });
    expect(untrusted.status).toBe(400);
  });
});
