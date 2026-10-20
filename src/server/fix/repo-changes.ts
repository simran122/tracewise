import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MAX_FIX_DIFF_CHARS } from "../../shared/schemas/fix.js";

const run = promisify(execFile);

/** What a repo looked like before a fix: a commit object of the working tree, plus the untracked files. */
export interface RepoBaseline {
  readonly cwd: string;
  /** Null when the folder isn't a git repository: then there's no diff to show. */
  readonly commit: string | null;
  readonly untracked: ReadonlySet<string>;
}

export interface RepoDiff {
  readonly diff: string | null;
  readonly filesChanged: readonly string[];
}

/** Reads a repo's changes from git, so a fix report's diff is what changed on disk, not what an agent says. */
export interface RepoChanges {
  snapshot(cwd: string): Promise<RepoBaseline>;
  since(baseline: RepoBaseline): Promise<RepoDiff>;
}

/** Where a repo stands before Fix it edits it: shown in the confirmation, so your own work is never a surprise. */
export interface RepoState {
  /** The checked-out branch; null when HEAD is detached. */
  readonly branch: string | null;
  /** Changed or new files in the repo's folder (`git status`). */
  readonly uncommitted: number;
  /** Commits not on the upstream branch; null when the branch has no upstream. */
  readonly unpushed: number | null;
}

/** Reads a repo's state with read-only git commands; null when the folder isn't a git repository. */
export interface RepoStatus {
  state(cwd: string): Promise<RepoState | null>;
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_NEW_FILES = 50;

/** git's exit code 1 from `diff --no-index` means "they differ"; its output is the diff. */
const outputOf = (error: unknown): string | null =>
  error !== null && typeof error === "object" && "code" in error && error.code === 1 && "stdout" in error
    ? String(error.stdout)
    : null;

/**
 * `git stash create` records the working tree as a commit without touching files, the index or any ref, so
 * your own uncommitted work before the fix is part of the baseline and never counted as the fix.
 * ponytail: an untracked file that existed before and was edited by the fix isn't in the diff; add it when a
 * fix needs to edit one.
 */
export class GitRepoChanges implements RepoChanges, RepoStatus {
  async state(cwd: string): Promise<RepoState | null> {
    const git = (args: readonly string[]) => this.git(cwd, args);
    try {
      await git(["rev-parse", "--is-inside-work-tree"]);
    } catch {
      return null;
    }
    const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD")).trim();
    const status = await git(["status", "--porcelain", "--", "."]);
    const unpushed = await git(["rev-list", "--count", "@{upstream}..HEAD"]).then(
      (count) => Number(count.trim()),
      () => null,
    );
    return {
      branch: branch === "HEAD" ? null : branch,
      uncommitted: status.split("\n").filter(Boolean).length,
      unpushed,
    };
  }

  async snapshot(cwd: string): Promise<RepoBaseline> {
    const git = (args: readonly string[]) => this.git(cwd, args);
    try {
      await git(["rev-parse", "--is-inside-work-tree"]);
    } catch {
      return { cwd, commit: null, untracked: new Set() };
    }
    const stash = (await git(["stash", "create"])).trim();
    const head = stash || (await git(["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")).trim();
    return { cwd, commit: head || EMPTY_TREE, untracked: new Set(await this.untracked(cwd)) };
  }

  async since(baseline: RepoBaseline): Promise<RepoDiff> {
    const { cwd, commit } = baseline;
    if (!commit) return { diff: null, filesChanged: [] };
    // Only this repo's folder, with paths relative to it: a repo can live inside a bigger git repo (a monorepo, or
    // the sample shop inside Tracewise), whose other changes are not this fix's.
    const tracked = await this.git(cwd, ["diff", "--relative", commit, "--", "."]);
    const trackedFiles = (await this.git(cwd, ["diff", "--relative", "--name-only", commit, "--", "."]))
      .split("\n")
      .filter(Boolean);
    const added = (await this.untracked(cwd))
      .filter((file) => !baseline.untracked.has(file))
      .slice(0, MAX_NEW_FILES);
    const addedDiffs = await Promise.all(
      added.map((file) =>
        this.git(cwd, ["diff", "--no-index", "--", "/dev/null", file]).catch(
          (error: unknown) => outputOf(error) ?? "",
        ),
      ),
    );
    const diff = [tracked, ...addedDiffs].filter(Boolean).join("");
    return {
      diff: diff.length > MAX_FIX_DIFF_CHARS ? `${diff.slice(0, MAX_FIX_DIFF_CHARS)}\n…(truncated)` : diff,
      filesChanged: [...trackedFiles, ...added],
    };
  }

  private async untracked(cwd: string): Promise<string[]> {
    return (await this.git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]))
      .split("\0")
      .filter(Boolean);
  }

  private async git(cwd: string, args: readonly string[]): Promise<string> {
    const { stdout } = await run("git", ["-C", cwd, ...args], {
      maxBuffer: 16 * 1024 * 1024,
      // Read-only commands must not take git's index lock (a fix may be running git itself).
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  }
}
