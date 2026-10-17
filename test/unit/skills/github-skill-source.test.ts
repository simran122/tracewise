import { describe, expect, it } from "vitest";
import { Database } from "../../../src/server/persistence/database.js";
import { GitHubSkillSource, readFrontMatter } from "../../../src/server/skills/github-skill-source.js";
import { SqliteSourceCache } from "../../../src/server/skills/skill-catalog.js";

const SHA = "a".repeat(40);
const SKILL_MD =
  "---\nname: systematic-debugging\ndescription: >\n  Use when debugging.\n  Find the root cause first.\n---\n# Body\n";

/** A tiny GitHub: one repo with one skill folder (SKILL.md + a script) and one folder without SKILL.md. */
const fakeGitHub = (overrides: Record<string, Response> = {}) => {
  const calls: string[] = [];
  const routes: Record<string, () => Response> = {
    "https://api.github.com/repos/obra/superpowers": () =>
      Response.json({ stargazers_count: 42, pushed_at: "2026-10-01T00:00:00Z" }),
    "https://api.github.com/repos/obra/superpowers/commits/HEAD": () => new Response(SHA),
    [`https://api.github.com/repos/obra/superpowers/git/trees/${SHA}?recursive=1`]: () =>
      Response.json({
        tree: [
          { path: "skills", mode: "040000", type: "tree", sha: "t0" },
          { path: "skills/debugging", mode: "040000", type: "tree", sha: "folder-1" },
          { path: "skills/debugging/SKILL.md", mode: "100644", type: "blob", sha: "b1" },
          { path: "skills/debugging/find.sh", mode: "100755", type: "blob", sha: "b2" },
          { path: "skills/notes/README.md", mode: "100644", type: "blob", sha: "b3" },
        ],
      }),
    [`https://raw.githubusercontent.com/obra/superpowers/${SHA}/skills/debugging/SKILL.md`]: () =>
      new Response(SKILL_MD),
    [`https://raw.githubusercontent.com/obra/superpowers/${SHA}/skills/debugging/find.sh`]: () =>
      new Response("#!/bin/sh\ngrep -rn TODO .\n"),
    [`https://api.github.com/repos/obra/superpowers/compare/${SHA}...${"b".repeat(40)}`]: () =>
      Response.json({
        files: [
          { filename: "skills/debugging/SKILL.md", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" },
          { filename: "skills/other/SKILL.md", status: "modified", patch: "@@ elsewhere" },
        ],
      }),
  };
  const fetchFn = (url: string): Promise<Response> => {
    calls.push(url);
    const override = overrides[url];
    if (override) return Promise.resolve(override);
    const route = routes[url];
    return Promise.resolve(route ? route() : new Response("not found", { status: 404 }));
  };
  return { calls, fetchFn, source: new GitHubSkillSource(fetchFn) };
};

describe("GitHubSkillSource", () => {
  it("lists the skill folders of the default branch's commit, with their front matter", async () => {
    const { source, calls } = fakeGitHub();
    const listing = await source.listing("obra/superpowers");
    expect(listing).toEqual({
      source: "obra/superpowers",
      commitSha: SHA,
      stars: 42,
      updatedAt: "2026-10-01T00:00:00Z",
      skills: [
        {
          path: "skills/debugging",
          name: "systematic-debugging",
          description: "Use when debugging. Find the root cause first.",
        },
      ],
    });
    // Cached: a second search doesn't spend GitHub's hourly limit again.
    const before = calls.length;
    await source.listing("obra/superpowers");
    expect(calls.length).toBe(before);
  });

  it("after one read, a restart costs two API requests per listing and a review costs none", async () => {
    const cache = new SqliteSourceCache(new Database(":memory:"));
    const cold = await new GitHubSkillSource(fakeGitHub().fetchFn, Date.now, cache).listing(
      "obra/superpowers",
    );

    // A restart: a new adapter (empty memory), the same database.
    const again = fakeGitHub();
    const restarted = new GitHubSkillSource(again.fetchFn, Date.now, cache);
    const warm = await restarted.listing("obra/superpowers");
    expect(warm.skills).toEqual(cold.skills);
    expect(again.calls).toHaveLength(2);
    expect(again.calls.some((url) => url.includes("raw.githubusercontent.com"))).toBe(false);

    const before = again.calls.length;
    await restarted.files("obra/superpowers", SHA, "skills/debugging");
    const apiCalls = again.calls.slice(before).filter((url) => url.startsWith("https://api.github.com"));
    expect(apiCalls).toEqual([]);
  });

  it("shows the last kept listing when GitHub's limit is reached, and fails plainly when there is none", async () => {
    const cache = new SqliteSourceCache(new Database(":memory:"));
    const kept = [{ path: "skills/debugging", name: "systematic-debugging", description: "d" }];
    cache.putSkills("obra/superpowers", SHA, kept);
    const limited = () => Promise.resolve(new Response("rate limited", { status: 403 }));
    const listing = await new GitHubSkillSource(limited, Date.now, cache).listing("obra/superpowers");
    expect(listing).toMatchObject({ commitSha: SHA, stars: null, skills: kept });
    await expect(new GitHubSkillSource(limited).listing("obra/superpowers")).rejects.toMatchObject({
      code: "SKILL_SOURCE_LIMIT",
    });
  });

  it("reads every file of a folder at the exact commit, with the executable bit", async () => {
    const { source } = fakeGitHub();
    const files = await source.files("obra/superpowers", SHA, "skills/debugging");
    expect(files.map((f) => [f.path, f.executable, f.content.toString()])).toEqual([
      ["SKILL.md", false, SKILL_MD],
      ["find.sh", true, "#!/bin/sh\ngrep -rn TODO .\n"],
    ]);
    expect(await source.folderId("obra/superpowers", SHA, "skills/debugging")).toBe("folder-1");
    await expect(source.files("obra/superpowers", SHA, "skills/missing")).rejects.toThrow(/no skill at/);
  });

  it("refuses a skill too large to review, as a clear 400-style error rather than a crash", async () => {
    const tree = Array.from({ length: 201 }, (_, i) => ({
      path: `skills/huge/f${String(i)}.md`,
      mode: "100644",
      type: "blob",
      sha: `s${String(i)}`,
      size: 10,
    }));
    const { source } = fakeGitHub({
      [`https://api.github.com/repos/obra/superpowers/git/trees/${SHA}?recursive=1`]: Response.json({ tree }),
    });
    const refused = source.files("obra/superpowers", SHA, "skills/huge");
    await expect(refused).rejects.toThrow(/too large to review here \(201 files/);
    await expect(refused).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("diffs only the skill's folder, and says plainly when GitHub's limit is reached", async () => {
    const { source } = fakeGitHub();
    const diff = await source.diff("obra/superpowers", SHA, "b".repeat(40), "skills/debugging");
    expect(diff).toContain("+new");
    expect(diff).not.toContain("elsewhere");

    const limited = fakeGitHub({
      "https://api.github.com/repos/obra/superpowers": new Response("rate limited", { status: 403 }),
    }).source;
    await expect(limited.listing("obra/superpowers")).rejects.toMatchObject({
      code: "SKILL_SOURCE_LIMIT",
      message: expect.stringMatching(/hourly limit/) as unknown,
    });
    const offline = new GitHubSkillSource(() => Promise.reject(new TypeError("fetch failed")));
    await expect(offline.listing("obra/superpowers")).rejects.toMatchObject({ code: "SKILL_SOURCE_FAILED" });
  });

  it("reads front matter only when it has a name and a description", () => {
    expect(readFrontMatter(SKILL_MD)).toEqual({
      name: "systematic-debugging",
      description: "Use when debugging. Find the root cause first.",
    });
    expect(readFrontMatter("# no front matter")).toBeNull();
    expect(readFrontMatter("---\nname: x\n---\n")).toBeNull();
    expect(readFrontMatter("---\nname: [unclosed\n---\n")).toBeNull();
  });
});
