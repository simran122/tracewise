import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitRepoChanges } from "../../../src/server/fix/repo-changes.js";

const dirs: string[] = [];
const repo = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "fix-repo-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  writeFileSync(join(dir, "quote.js"), "export const total = (a, b) => a - b;\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GitRepoChanges", () => {
  it("diffs only what changed after the snapshot, leaving your earlier uncommitted work out", async () => {
    const dir = repo();
    writeFileSync(join(dir, "notes.md"), "my own work in progress\n");
    writeFileSync(join(dir, "quote.js"), "export const total = (a, b) => a - b; // mine\n");
    const changes = new GitRepoChanges();

    const baseline = await changes.snapshot(dir);
    // The snapshot didn't touch the working tree or the index.
    expect(readFileSync(join(dir, "quote.js"), "utf8")).toContain("// mine");
    expect(execFileSync("git", ["-C", dir, "stash", "list"]).toString()).toBe("");

    writeFileSync(join(dir, "quote.js"), "export const total = (a, b) => a + b; // mine\n");
    writeFileSync(join(dir, "quote.test.js"), "test('adds', () => {});\n");
    const { diff, filesChanged } = await changes.since(baseline);

    expect(filesChanged).toEqual(["quote.js", "quote.test.js"]);
    expect(diff).toContain("-export const total = (a, b) => a - b; // mine");
    expect(diff).toContain("+export const total = (a, b) => a + b; // mine");
    expect(diff).toContain("+test('adds', () => {});");
    expect(diff).not.toContain("notes.md");
  });

  it("keeps a repo inside a bigger git repo to its own folder, with paths relative to it", async () => {
    // Like the sample shop inside Tracewise, or one app of a monorepo: the parent's other changes aren't this fix's.
    const root = repo();
    const web = join(root, "shop-web");
    mkdirSync(web);
    writeFileSync(join(web, "cart.js"), "export const price = null;\n");
    execFileSync("git", ["-C", root, "add", "."]);
    execFileSync("git", ["-C", root, "commit", "-q", "-m", "web"]);
    const changes = new GitRepoChanges();

    const baseline = await changes.snapshot(web);
    writeFileSync(join(web, "cart.js"), "export const price = 0;\n");
    writeFileSync(join(root, "quote.js"), "// someone else's change in the parent repo\n");
    const { diff, filesChanged } = await changes.since(baseline);

    expect(filesChanged).toEqual(["cart.js"]);
    expect(diff).toContain("+export const price = 0;");
    expect(diff).not.toContain("quote.js");
    expect(diff).not.toContain("shop-web/");
  });

  it("reports no diff for a folder that isn't a git repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fix-plain-"));
    dirs.push(dir);
    const changes = new GitRepoChanges();
    expect(await changes.since(await changes.snapshot(dir))).toEqual({ diff: null, filesChanged: [] });
  });

  it("reads where a repo stands for the Fix confirmation: branch, uncommitted files, unpushed commits", async () => {
    const changes = new GitRepoChanges();
    const remote = repo();
    const dir = mkdtempSync(join(tmpdir(), "fix-clone-"));
    dirs.push(dir);
    execFileSync("git", ["clone", "-q", remote, dir]);
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    const branch = git("rev-parse", "--abbrev-ref", "HEAD").toString().trim();
    expect(await changes.state(dir)).toEqual({ branch, uncommitted: 0, unpushed: 0 });

    writeFileSync(join(dir, "quote.js"), "export const total = (a, b) => a + b;\n");
    git("commit", "-qam", "local fix");
    writeFileSync(join(dir, "notes.md"), "wip\n");
    expect(await changes.state(dir)).toEqual({ branch, uncommitted: 1, unpushed: 1 });
    // No upstream: unpushed is unknown, not zero.
    expect(await changes.state(remote)).toMatchObject({ unpushed: null });
    const plain = mkdtempSync(join(tmpdir(), "fix-plain-"));
    dirs.push(plain);
    expect(await changes.state(plain)).toBeNull();
  });
});
