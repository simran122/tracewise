import { parse } from "yaml";
import { z } from "zod";
import { DomainError, NotFoundError, ValidationError, errorWithCause } from "../core/errors.js";

/** GitHub couldn't be read now (the network, an unexpected answer). */
export class SkillSourceError extends DomainError {
  readonly code: string = "SKILL_SOURCE_FAILED";
}

/** GitHub's hourly limit: a definite answer for now, so the dashboard shows it at once instead of retrying. */
export class SkillSourceLimitError extends SkillSourceError {
  override readonly code = "SKILL_SOURCE_LIMIT";
}

/** One skill folder in a source at a commit. */
export interface SourceSkill {
  /** The folder holding SKILL.md, e.g. "skills/systematic-debugging". */
  readonly path: string;
  readonly name: string;
  readonly description: string;
}

export interface SourceListing {
  readonly source: string;
  readonly commitSha: string;
  readonly stars: number | null;
  readonly updatedAt: string | null;
  readonly skills: readonly SourceSkill[];
}

export interface SourceFile {
  /** Relative to the skill's folder. */
  readonly path: string;
  readonly content: Buffer;
  readonly executable: boolean;
}

/** Adapter per kind of skill source (PLAN §10c); GitHub is the one there is. */
export interface SkillSourceAdapter {
  /** The skills on the source's default branch now. */
  /** `fresh`: ask the source now (an update check), never answer from what's kept. */
  listing(source: string, options?: { readonly fresh?: boolean }): Promise<SourceListing>;
  /** Every file of one skill folder at a commit. Refuses folders too big to review. */
  files(source: string, commitSha: string, dir: string): Promise<SourceFile[]>;
  /** Git's id for the folder's content at a commit (null: the folder is gone). Equal ids, same content. */
  folderId(source: string, commitSha: string, dir: string): Promise<string | null>;
  /** Unified diff of one folder between two commits. */
  diff(source: string, fromSha: string, toSha: string, dir: string): Promise<string>;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** One entry of a repo's git tree at a commit. */
export interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly size?: number | undefined;
}

/**
 * What a source holds at a commit never changes, so it's kept across restarts: the skill list (otherwise one request
 * per SKILL.md) and the git tree (the only GitHub API request a review needs). After the first read, reviewing costs
 * no API request, and a listing costs two small ones.
 */
export interface SourceCache {
  skills(source: string, commitSha: string): readonly SourceSkill[] | null;
  /** The last listing kept for a source, whatever its commit (shown when GitHub can't be read now). */
  latest(source: string): { readonly commitSha: string; readonly skills: readonly SourceSkill[] } | null;
  putSkills(source: string, commitSha: string, skills: readonly SourceSkill[]): void;
  tree(source: string, commitSha: string): readonly TreeEntry[] | null;
  putTree(source: string, commitSha: string, tree: readonly TreeEntry[]): void;
}

export const NO_SOURCE_CACHE: SourceCache = {
  skills: () => null,
  latest: () => null,
  putSkills: () => undefined,
  tree: () => null,
  putTree: () => undefined,
};

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const TIMEOUT_MS = 15_000;
const LISTING_TTL_MS = 10 * 60_000;
/** Real skills bundle many files (anthropics/skills' claude-api has 96; canvas-design ships 5 MB of fonts). */
export const MAX_SKILL_FILES = 200;
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SKILL_BYTES = 10 * 1024 * 1024;

const repoInfo = z.object({
  stargazers_count: z.number().optional(),
  pushed_at: z.string().nullable().optional(),
});
const commitInfo = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/, "a commit SHA") });
const treeInfo = z.object({
  truncated: z.boolean().optional(),
  tree: z.array(
    z.object({
      path: z.string(),
      mode: z.string(),
      type: z.string(),
      sha: z.string(),
      size: z.number().optional(),
    }),
  ),
});
const compareInfo = z.object({
  files: z
    .array(z.object({ filename: z.string(), status: z.string(), patch: z.string().optional() }))
    .optional(),
});
const frontMatter = z.object({ name: z.string(), description: z.string() }).loose();

/** A relative path that stays inside its folder (no "..", no absolute paths). */
const safeRelative = (path: string): boolean =>
  path.length > 0 && !path.startsWith("/") && !path.split("/").some((part) => part === ".." || part === "");

/** The name and description from SKILL.md's front matter; null when it has none or they're missing. */
export const readFrontMatter = (text: string): { name: string; description: string } | null => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  try {
    const parsed = frontMatter.safeParse(parse(match[1] ?? ""));
    return parsed.success
      ? { name: parsed.data.name.trim(), description: parsed.data.description.trim() }
      : null;
  } catch {
    return null;
  }
};

/**
 * Reads skills from public GitHub repos: the default branch's commit, its tree, and raw files at that commit
 * (unauthenticated: the API allows 60 requests an hour, so listings are cached and trees are fetched once per
 * commit). Every file is read at an exact commit, which is what gets reviewed and pinned.
 */
export class GitHubSkillSource implements SkillSourceAdapter {
  private readonly listings = new Map<string, { readonly at: number; readonly listing: SourceListing }>();
  private readonly trees = new Map<string, readonly TreeEntry[]>();

  constructor(
    private readonly fetchFn: Fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly cache: SourceCache = NO_SOURCE_CACHE,
  ) {}

  async listing(source: string, options: { readonly fresh?: boolean } = {}): Promise<SourceListing> {
    const cached = this.listings.get(source);
    if (!options.fresh && cached && this.now() - cached.at < LISTING_TTL_MS) return cached.listing;
    let repoJson: unknown;
    let sha: string;
    try {
      // In parallel, and the default branch's commit as a bare SHA (the full commit JSON is slow to send).
      [repoJson, sha] = await Promise.all([
        this.json(`${API}/repos/${source}`),
        this.get(`${API}/repos/${source}/commits/HEAD`, { accept: "application/vnd.github.sha" }).then((r) =>
          r.text(),
        ),
      ]);
    } catch (error: unknown) {
      // GitHub's hourly limit or no network: the last listing kept is still worth showing (installs re-read
      // the exact commit anyway, so nothing unreviewed can slip in).
      // An update check must not mistake the kept listing for "nothing new".
      const kept = options.fresh ? null : this.cache.latest(source);
      if (!(error instanceof SkillSourceError) || !kept) throw error;
      return { source, commitSha: kept.commitSha, stars: null, updatedAt: null, skills: kept.skills };
    }
    const repo = repoInfo.parse(repoJson);
    const commit = commitInfo.parse({ sha: sha.trim() });
    const skills = this.cache.skills(source, commit.sha) ?? (await this.readSkills(source, commit.sha));
    this.cache.putSkills(source, commit.sha, skills);
    const listing: SourceListing = {
      source,
      commitSha: commit.sha,
      stars: repo.stargazers_count ?? null,
      updatedAt: repo.pushed_at ?? null,
      skills,
    };
    this.listings.set(source, { at: this.now(), listing });
    return listing;
  }

  /** Every SKILL.md at a commit, read in parallel: the slow part, so it's cached per commit. */
  private async readSkills(source: string, commitSha: string): Promise<SourceSkill[]> {
    const tree = await this.tree(source, commitSha);
    const manifests = tree.filter((e) => e.type === "blob" && /(^|\/)SKILL\.md$/.test(e.path)).slice(0, 200);
    const skills = await Promise.all(
      manifests.map(async (entry): Promise<SourceSkill | null> => {
        const meta = readFrontMatter((await this.raw(source, commitSha, entry.path)).toString("utf8"));
        const dir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
        return meta && dir ? { path: dir, ...meta } : null;
      }),
    );
    return skills.filter((s): s is SourceSkill => s !== null);
  }

  async files(source: string, commitSha: string, dir: string): Promise<SourceFile[]> {
    const prefix = `${dir}/`;
    const entries = (await this.tree(source, commitSha)).filter(
      (e) => e.type === "blob" && e.path.startsWith(prefix),
    );
    if (entries.length === 0) {
      throw new NotFoundError(`${source} has no skill at ${dir} in commit ${commitSha.slice(0, 7)}.`);
    }
    const total = entries.reduce((sum, e) => sum + (e.size ?? 0), 0);
    if (entries.length > MAX_SKILL_FILES || total > MAX_SKILL_BYTES) {
      throw new ValidationError(
        `This skill is too large to review here (${String(entries.length)} files, ${(total / 1024 / 1024).toFixed(1)} MB).`,
      );
    }
    return Promise.all(
      entries.map(async (entry) => {
        const path = entry.path.slice(prefix.length);
        if (!safeRelative(path)) {
          throw new ValidationError(`Refusing a file outside the skill folder: ${entry.path}`);
        }
        const content = await this.raw(source, commitSha, entry.path);
        if (content.length > MAX_SKILL_FILE_BYTES) {
          throw new ValidationError(
            `${path} is larger than ${String(MAX_SKILL_FILE_BYTES / 1024 / 1024)} MB.`,
          );
        }
        return { path, content, executable: entry.mode === "100755" };
      }),
    );
  }

  async folderId(source: string, commitSha: string, dir: string): Promise<string | null> {
    return (await this.tree(source, commitSha)).find((e) => e.type === "tree" && e.path === dir)?.sha ?? null;
  }

  async diff(source: string, fromSha: string, toSha: string, dir: string): Promise<string> {
    const compared = compareInfo.parse(
      await this.json(`${API}/repos/${source}/compare/${fromSha}...${toSha}`),
    );
    const prefix = `${dir}/`;
    return (compared.files ?? [])
      .filter((file) => file.filename.startsWith(prefix))
      .map(
        (file) =>
          `--- a/${file.filename}\n+++ b/${file.filename}\n${file.patch ?? `(${file.status}; no text diff)`}\n`,
      )
      .join("");
  }

  private async tree(source: string, commitSha: string): Promise<readonly TreeEntry[]> {
    const key = `${source}@${commitSha}`;
    const cached = this.trees.get(key) ?? this.cache.tree(source, commitSha);
    if (cached) {
      this.trees.set(key, cached);
      return cached;
    }
    const tree = treeInfo.parse(await this.json(`${API}/repos/${source}/git/trees/${commitSha}?recursive=1`));
    if (tree.truncated) {
      throw new ValidationError(`${source} is too large to list; add a smaller skills repository.`);
    }
    this.trees.set(key, tree.tree);
    this.cache.putTree(source, commitSha, tree.tree);
    return tree.tree;
  }

  private async json(url: string): Promise<unknown> {
    const response = await this.get(url, { accept: "application/vnd.github+json" });
    return response.json();
  }

  private async raw(source: string, commitSha: string, path: string): Promise<Buffer> {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return Buffer.from(await (await this.get(`${RAW}/${source}/${commitSha}/${encoded}`, {})).arrayBuffer());
  }

  private async get(url: string, headers: Record<string, string>): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        headers: { "user-agent": "tracewise", ...headers },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error: unknown) {
      throw new SkillSourceError(`GitHub couldn't be reached: ${errorWithCause(error)}`, { cause: error });
    }
    if (response.status === 403 || response.status === 429) {
      throw new SkillSourceLimitError(
        "GitHub's hourly limit for unauthenticated requests was reached. Try again later.",
      );
    }
    if (response.status === 404) {
      throw new NotFoundError(`Not found on GitHub: ${url.replace(/^https:\/\/[^/]+\//, "")}`);
    }
    if (!response.ok) throw new SkillSourceError(`GitHub answered ${String(response.status)} for ${url}`);
    return response;
  }
}
