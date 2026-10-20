import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../../../src/server/persistence/database.js";
import type { SkillSourceAdapter, SourceFile } from "../../../src/server/skills/github-skill-source.js";
import { SkillCatalog } from "../../../src/server/skills/skill-catalog.js";
import { FixedClock } from "../../support/fakes.js";

const V1 = "1".repeat(40);
const V2 = "2".repeat(40);
const manifest = (body: string, name = "systematic-debugging"): SourceFile => ({
  path: "SKILL.md",
  content: Buffer.from(`---\nname: ${name}\ndescription: Find the root cause first.\n---\n${body}\n`),
  executable: false,
});

/** One source, one skill; `head` moves when the test publishes a new commit. */
const fakeSource = () => {
  const state = {
    head: V1,
    folders: { [V1]: "folder-v1", [V2]: "folder-v1" } as Record<string, string>,
    offline: false,
    freshAsks: 0,
  };
  const files: Record<string, SourceFile[]> = {
    [V1]: [
      manifest("v1"),
      { path: "scripts/find.sh", content: Buffer.from("#!/bin/sh\necho hi\n"), executable: true },
    ],
    [V2]: [manifest("v2")],
  };
  const adapter: SkillSourceAdapter = {
    listing: (source, options) => {
      if (options?.fresh) state.freshAsks += 1;
      if (state.offline) return Promise.reject(new Error("GitHub couldn't be reached"));
      return source === "obra/superpowers"
        ? Promise.resolve({
            source,
            commitSha: state.head,
            stars: 10,
            updatedAt: null,
            skills: [
              {
                path: "skills/debugging",
                name: "systematic-debugging",
                description: "Find the root cause first.",
              },
            ],
          })
        : Promise.reject(new Error("GitHub's hourly limit was reached."));
    },
    files: (_source, sha) => Promise.resolve(files[sha] ?? []),
    folderId: (_source, sha) => Promise.resolve(state.folders[sha] ?? null),
    diff: (_s, from, to) => Promise.resolve(`diff ${from.slice(0, 1)}..${to.slice(0, 1)}\n-v1\n+v2\n`),
  };
  return { state, adapter };
};

const setup = (sources = ["obra/superpowers"]) => {
  const { state, adapter } = fakeSource();
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  const catalog = new SkillCatalog(new Database(":memory:"), adapter, () => sources, dir, new FixedClock());
  return { state, catalog, dir };
};

const ID = "obra/superpowers:skills/debugging";

describe("SkillCatalog", () => {
  it("searches every trusted source by words, and reports a source it couldn't read instead of failing", async () => {
    const { catalog } = setup(["obra/superpowers", "someone/else"]);
    const found = await catalog.search("root cause");
    expect(found.candidates.map((c) => [c.id, c.installed])).toEqual([[ID, false]]);
    expect(found.problems).toEqual(["someone/else: GitHub's hourly limit was reached."]);
    expect((await catalog.search("kubernetes")).candidates).toEqual([]);
  });

  it("shows every file for review and flags scripts", async () => {
    const { catalog } = setup();
    const review = await catalog.review(ID);
    expect(review.commitSha).toBe(V1);
    expect(review.hasScripts).toBe(true);
    expect(review.files.map((f) => [f.path, f.script])).toEqual([
      ["SKILL.md", false],
      ["scripts/find.sh", true],
    ]);
  });

  it("installs exactly the reviewed commit, never executable, only from trusted sources", async () => {
    const { catalog, dir } = setup();
    const installed = await catalog.install({ id: ID, commitSha: V1, agents: ["dbg-frontend-debugger"] });
    expect(installed).toMatchObject({
      name: "systematic-debugging",
      commitSha: V1,
      hasScripts: true,
      enabled: true,
    });
    const script = join(dir, `systematic-debugging@${V1}`, "scripts/find.sh");
    expect(readFileSync(script, "utf8")).toContain("echo hi");
    expect(statSync(script).mode & 0o111).toBe(0);
    expect((await catalog.search("")).candidates[0]?.installed).toBe(true);

    await expect(catalog.install({ id: "evil/repo:skills/x", commitSha: V1, agents: "all" })).rejects.toThrow(
      /isn't one of your skill sources/,
    );
  });

  it("gives a skill only to the agents you chose, and none while it's off", async () => {
    const { catalog } = setup();
    await catalog.install({ id: ID, commitSha: V1, agents: ["dbg-frontend-debugger"] });
    expect(catalog.forAgent("dbg-frontend-debugger").map((s) => s.name)).toEqual(["systematic-debugging"]);
    expect(catalog.forAgent("dbg-api-debugger")).toEqual([]);
    catalog.update("systematic-debugging", { agents: "all" });
    expect(catalog.forAgent("dbg-triage")).toHaveLength(1);
    catalog.update("systematic-debugging", { enabled: false });
    expect(catalog.forAgent("dbg-triage")).toEqual([]);
  });

  it("offers an update only when the skill's folder changed, and moves only to the commit you reviewed", async () => {
    const { catalog, state, dir } = setup();
    await catalog.install({ id: ID, commitSha: V1, agents: "all" });

    // A new commit elsewhere in the repo: same folder content, nothing to approve.
    state.head = V2;
    expect((await catalog.checkUpdates()).skills[0]?.update).toBeNull();

    state.folders[V2] = "folder-v2";
    expect((await catalog.checkUpdates()).skills[0]?.update?.commitSha).toBe(V2);
    expect((await catalog.updateReview("systematic-debugging")).diff).toContain("+v2");
    // Runs keep the pinned version until you approve.
    expect(catalog.forAgent("dbg-triage")[0]?.dir).toContain(V1);

    await expect(catalog.approveUpdate("systematic-debugging", V1)).rejects.toThrow(
      /isn't the update you reviewed/,
    );
    const updated = await catalog.approveUpdate("systematic-debugging", V2);
    expect(updated).toMatchObject({ commitSha: V2, update: null, hasScripts: false, agents: "all" });
    expect(existsSync(join(dir, `systematic-debugging@${V1}`))).toBe(false);
    expect(readFileSync(join(dir, `systematic-debugging@${V2}`, "SKILL.md"), "utf8")).toContain("v2");
  });

  it("installs your own SKILL.md, pinned by its content hash, and a new upload replaces it", async () => {
    const { catalog, dir } = setup();
    const first = "---\nname: my-runbook\ndescription: Our deploy checks.\n---\n# Runbook v1\n";
    const installed = await catalog.upload({ content: first, agents: ["dbg-infra-debugger"] });
    // Git's blob id for the same bytes, so the version can be checked with `git hash-object`.
    const blobId = execFileSync("git", ["hash-object", "--stdin"], { input: first }).toString().trim();
    expect(installed).toMatchObject({
      name: "my-runbook",
      source: "upload",
      commitSha: blobId,
      description: "Our deploy checks.",
      agents: ["dbg-infra-debugger"],
      hasScripts: false,
    });
    expect(readFileSync(join(dir, `my-runbook@${blobId}`, "SKILL.md"), "utf8")).toBe(first);
    expect(catalog.forAgent("dbg-infra-debugger").map((s) => s.name)).toEqual(["my-runbook"]);

    const second = await catalog.upload({ content: first.replace("v1", "v2"), agents: "all" });
    expect(second.agents).toBe("all");
    expect(existsSync(join(dir, `my-runbook@${blobId}`))).toBe(false);
    expect(readFileSync(join(dir, `my-runbook@${second.commitSha}`, "SKILL.md"), "utf8")).toContain("v2");
    // Uploads have no source to check: the update check leaves them alone.
    expect((await catalog.checkUpdates()).skills.find((s) => s.name === "my-runbook")?.update).toBeNull();
  });

  it("refuses an upload without front matter, with a bad name, or taking a GitHub skill's name", async () => {
    const { catalog } = setup();
    await expect(catalog.upload({ content: "# just markdown", agents: "all" })).rejects.toMatchObject({
      fields: { content: "SKILL.md needs front matter with a name and a description." },
      message: "SKILL.md needs front matter with a name and a description.",
    });
    await expect(
      catalog.upload({ content: "---\nname: My Skill\ndescription: d\n---\n", agents: "all" }),
    ).rejects.toHaveProperty("fields.content");
    await catalog.install({ id: ID, commitSha: V1, agents: "all" });
    await expect(
      catalog.upload({ content: "---\nname: systematic-debugging\ndescription: mine\n---\n", agents: "all" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("asks the source afresh on every check, once per source, and names a source it couldn't reach", async () => {
    const { catalog, state } = setup();
    await catalog.install({ id: ID, commitSha: V1, agents: "all" });
    state.freshAsks = 0;
    expect(await catalog.checkUpdates()).toMatchObject({ problems: [] });
    expect(state.freshAsks).toBe(1);

    state.offline = true;
    const offline = await catalog.checkUpdates();
    expect(offline.problems).toEqual(["obra/superpowers: GitHub couldn't be reached"]);
    expect(offline.skills[0]?.update).toBeNull();
  });

  it("removes a skill and its files, and keeps agents' suggestions until dismissed", async () => {
    const { catalog, dir } = setup();
    await catalog.install({ id: ID, commitSha: V1, agents: "all" });
    await catalog.remove("systematic-debugging");
    expect(catalog.list()).toEqual([]);
    expect(existsSync(join(dir, `systematic-debugging@${V1}`))).toBe(false);

    catalog.suggest("run-1", "angular change detection", "The cart page is Angular");
    const [suggestion] = catalog.suggestions();
    expect(suggestion).toMatchObject({ runId: "run-1", query: "angular change detection" });
    catalog.dismissSuggestion(suggestion?.id ?? 0);
    expect(catalog.suggestions()).toEqual([]);
  });
});
