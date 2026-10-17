import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  type InstallSkillRequest,
  type InstalledSkill,
  type SkillAgents,
  type SkillCandidate,
  type SkillFile,
  type SkillReview,
  type SkillSuggestion,
  type SkillUpdateCheck,
  type SkillUpdateReview,
  type UpdateSkillRequest,
  type UploadSkillRequest,
  UPLOADED_SKILL_SOURCE,
  skillAgentsSchema,
  skillNameSchema,
} from "../../shared/schemas/skills.js";
import { ConflictError, NotFoundError, ValidationError, errorMessage } from "../core/errors.js";
import type { Clock } from "../core/system.js";
import type { Database } from "../persistence/database.js";
import {
  type SkillSourceAdapter,
  type SourceCache,
  type SourceFile,
  type SourceListing,
  type SourceSkill,
  type TreeEntry,
  readFrontMatter,
} from "./github-skill-source.js";

export const SKILLS_TABLES_SQL = `
  CREATE TABLE skills (
    name TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    path TEXT NOT NULL,
    description TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    folder_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    agents_json TEXT NOT NULL,
    has_scripts INTEGER NOT NULL,
    installed_at TEXT NOT NULL,
    update_sha TEXT,
    update_checked_at TEXT
  );
  CREATE TABLE skill_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    query TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dismissed INTEGER NOT NULL DEFAULT 0
  );
`;

/** The latest listing per source (see SourceCache). */
export const SKILL_LISTINGS_SQL = `
  CREATE TABLE skill_listings (
    source TEXT PRIMARY KEY,
    commit_sha TEXT NOT NULL,
    skills_json TEXT NOT NULL
  );
`;

/** Git trees per source and commit (see SourceCache); the last few commits per source are kept. */
export const SKILL_TREES_SQL = `
  CREATE TABLE skill_trees (
    source TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    tree_json TEXT NOT NULL,
    PRIMARY KEY (source, commit_sha)
  );
`;
const TREES_KEPT_PER_SOURCE = 10;

const skillsJson = z
  .string()
  .transform((v) =>
    z.array(z.object({ path: z.string(), name: z.string(), description: z.string() })).parse(JSON.parse(v)),
  );
const listingRow = z.object({ commit_sha: z.string(), skills_json: skillsJson });
const treeRow = z.object({
  tree_json: z.string().transform((v) =>
    z
      .array(
        z.object({
          path: z.string(),
          mode: z.string(),
          type: z.string(),
          sha: z.string(),
          size: z.number().optional(),
        }),
      )
      .parse(JSON.parse(v)),
  ),
});

/** Keeps what sources hold at each commit, so restarts and reviews don't spend GitHub's hourly limit. */
export class SqliteSourceCache implements SourceCache {
  constructor(private readonly db: Database) {}

  skills(source: string, commitSha: string): readonly SourceSkill[] | null {
    const row = this.db.get("SELECT * FROM skill_listings WHERE source = :source", listingRow, { source });
    return row?.commit_sha === commitSha ? row.skills_json : null;
  }

  latest(source: string): { readonly commitSha: string; readonly skills: readonly SourceSkill[] } | null {
    const row = this.db.get("SELECT * FROM skill_listings WHERE source = :source", listingRow, { source });
    return row ? { commitSha: row.commit_sha, skills: row.skills_json } : null;
  }

  putSkills(source: string, commitSha: string, skills: readonly SourceSkill[]): void {
    this.db.run(
      `INSERT INTO skill_listings (source, commit_sha, skills_json) VALUES (:source, :sha, :skills)
       ON CONFLICT (source) DO UPDATE SET commit_sha = excluded.commit_sha, skills_json = excluded.skills_json`,
      { source, sha: commitSha, skills: JSON.stringify(skills) },
    );
  }

  tree(source: string, commitSha: string): readonly TreeEntry[] | null {
    return (
      this.db.get("SELECT tree_json FROM skill_trees WHERE source = :source AND commit_sha = :sha", treeRow, {
        source,
        sha: commitSha,
      })?.tree_json ?? null
    );
  }

  putTree(source: string, commitSha: string, tree: readonly TreeEntry[]): void {
    this.db.transaction(() => {
      this.db.run(
        "INSERT OR REPLACE INTO skill_trees (source, commit_sha, tree_json) VALUES (:source, :sha, :tree)",
        { source, sha: commitSha, tree: JSON.stringify(tree) },
      );
      this.db.run(
        `DELETE FROM skill_trees WHERE source = :source AND rowid NOT IN
           (SELECT rowid FROM skill_trees WHERE source = :source ORDER BY rowid DESC LIMIT :keep)`,
        { source, keep: TREES_KEPT_PER_SOURCE },
      );
    });
  }
}

const skillRow = z.object({
  name: z.string(),
  source: z.string(),
  path: z.string(),
  description: z.string(),
  commit_sha: z.string(),
  folder_id: z.string().nullable(),
  enabled: z.number().transform((v) => v === 1),
  agents_json: z.string().transform((v): SkillAgents => skillAgentsSchema.parse(JSON.parse(v))),
  has_scripts: z.number().transform((v) => v === 1),
  installed_at: z.string(),
  update_sha: z.string().nullable(),
  update_checked_at: z.string().nullable(),
});
type SkillRow = z.infer<typeof skillRow>;

const suggestionRow = z.object({
  id: z.number(),
  run_id: z.string(),
  query: z.string(),
  reason: z.string(),
  created_at: z.string(),
});

const SCRIPT_EXTENSIONS = /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd)$/i;

/** Agents may run what a skill bundles (through the permission chain), so scripts are flagged for review. */
const isScript = (file: SourceFile, text: string | null): boolean =>
  file.executable || SCRIPT_EXTENSIONS.test(file.path) || (text?.startsWith("#!") ?? false);

const asText = (content: Buffer): string | null => (content.includes(0) ? null : content.toString("utf8"));

const reviewFile = (file: SourceFile): SkillFile => {
  const text = asText(file.content);
  return { path: file.path, size: file.content.length, text, script: isScript(file, text) };
};

const parseId = (id: string): { readonly source: string; readonly path: string } => {
  const at = id.indexOf(":");
  if (at <= 0) throw new ValidationError("Not a skill id.");
  return { source: id.slice(0, at), path: id.slice(at + 1) };
};

const toDto = (row: SkillRow): InstalledSkill => ({
  name: row.name,
  source: row.source,
  path: row.path,
  description: row.description,
  commitSha: row.commit_sha,
  enabled: row.enabled,
  agents: row.agents_json,
  hasScripts: row.has_scripts,
  installedAt: row.installed_at,
  update:
    row.update_sha && row.update_checked_at
      ? { commitSha: row.update_sha, checkedAt: row.update_checked_at }
      : null,
});

export interface SkillSearchResult {
  readonly candidates: SkillCandidate[];
  /** Sources that couldn't be read (e.g. GitHub's rate limit), one line each. */
  readonly problems: string[];
}

/** An installed skill on disk, for building a session's plugin. */
export interface InstalledSkillFolder {
  readonly name: string;
  readonly dir: string;
}

/** What sessions need: the enabled skills an agent was given. */
export interface SkillsForAgents {
  forAgent(agent: string): InstalledSkillFolder[];
}

/**
 * Online debugging skills (PLAN §10c): search trusted sources, review a skill's exact files at a commit, install it
 * pinned to that commit under `<home>/skills/<name>@<sha>/`, choose which agents get it, and approve updates by
 * their diff. Nothing installs itself: every change here comes from you.
 */
export class SkillCatalog implements SkillsForAgents {
  constructor(
    private readonly db: Database,
    private readonly adapter: SkillSourceAdapter,
    private readonly sources: () => readonly string[],
    private readonly skillsDir: string,
    private readonly clock: Clock,
  ) {}

  async search(query: string): Promise<SkillSearchResult> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const installed = new Set(this.rows().map((row) => `${row.source}:${row.path}`));
    const problems: string[] = [];
    const listings = await Promise.all(
      this.sources().map((source) =>
        this.adapter.listing(source).catch((error: unknown) => {
          problems.push(`${source}: ${errorMessage(error)}`);
          return null;
        }),
      ),
    );
    const candidates = listings.flatMap((listing) =>
      (listing?.skills ?? [])
        .filter((skill) => {
          const haystack = `${skill.name} ${skill.description}`.toLowerCase();
          return words.every((word) => haystack.includes(word));
        })
        .map((skill): SkillCandidate => ({
          id: `${listing?.source ?? ""}:${skill.path}`,
          source: listing?.source ?? "",
          path: skill.path,
          name: skill.name,
          description: skill.description,
          stars: listing?.stars ?? null,
          updatedAt: listing?.updatedAt ?? null,
          installed: installed.has(`${listing?.source ?? ""}:${skill.path}`),
        })),
    );
    return { candidates, problems };
  }

  /** The latest commit's version of a skill, file by file. */
  async review(id: string): Promise<SkillReview> {
    const { source, path } = this.trusted(id);
    const listing = await this.adapter.listing(source);
    const skill = listing.skills.find((s) => s.path === path);
    if (!skill) throw new NotFoundError(`${source} has no skill at ${path}.`);
    const files = (await this.adapter.files(source, listing.commitSha, path)).map(reviewFile);
    return {
      candidate: {
        id,
        source,
        path,
        name: skill.name,
        description: skill.description,
        stars: listing.stars,
        updatedAt: listing.updatedAt,
        installed: this.rows().some((row) => row.source === source && row.path === path),
      },
      commitSha: listing.commitSha,
      files,
      hasScripts: files.some((file) => file.script),
    };
  }

  /** Installs exactly the commit you reviewed. */
  async install(request: InstallSkillRequest): Promise<InstalledSkill> {
    const { source, path } = this.trusted(request.id);
    return this.installAt(source, path, request.commitSha, request.agents, true);
  }

  /**
   * Your own SKILL.md, added from a file. Pinned by its content hash (git's blob id), so the RCA can name the exact
   * version; adding the same name again replaces your earlier upload. Never checked for updates.
   */
  async upload(request: UploadSkillRequest): Promise<InstalledSkill> {
    const content = Buffer.from(request.content, "utf8");
    const blobId = createHash("sha1")
      .update(`blob ${String(content.length)}\0`)
      .update(content)
      .digest("hex");
    return this.store({
      source: UPLOADED_SKILL_SOURCE,
      path: "",
      commitSha: blobId,
      folderId: null,
      files: [{ path: "SKILL.md", content, executable: false }],
      agents: request.agents,
      enabled: true,
    });
  }

  list(): InstalledSkill[] {
    return this.rows().map(toDto);
  }

  update(name: string, change: UpdateSkillRequest): InstalledSkill {
    const row = this.row(name);
    this.db.run("UPDATE skills SET enabled = :enabled, agents_json = :agents WHERE name = :name", {
      name,
      enabled: (change.enabled ?? row.enabled) ? 1 : 0,
      agents: JSON.stringify(change.agents ?? row.agents_json),
    });
    return toDto(this.row(name));
  }

  async remove(name: string): Promise<void> {
    const row = this.row(name);
    this.db.run("DELETE FROM skills WHERE name = :name", { name });
    await rm(this.dirOf(name, row.commit_sha), { recursive: true, force: true });
  }

  /** Marks skills whose folder changed on the source's default branch (runs keep the pinned version). */
  async checkUpdates(): Promise<SkillUpdateCheck> {
    const problems: string[] = [];
    // One fresh look per source, shared by its skills.
    const latest = new Map<string, Promise<SourceListing | null>>();
    const listingOf = (source: string): Promise<SourceListing | null> => {
      const known = latest.get(source);
      if (known) return known;
      const asked = this.adapter.listing(source, { fresh: true }).catch((error: unknown) => {
        problems.push(`${source}: ${errorMessage(error)}`);
        return null;
      });
      latest.set(source, asked);
      return asked;
    };
    for (const row of this.rows().filter((r) => r.source !== UPLOADED_SKILL_SOURCE)) {
      // A source that can't be reached now is checked again next time; its skills keep what they had.
      const listing = await listingOf(row.source);
      if (!listing) continue;
      const changed =
        listing.commitSha !== row.commit_sha &&
        (await this.adapter.folderId(row.source, listing.commitSha, row.path)) !== row.folder_id;
      this.db.run("UPDATE skills SET update_sha = :sha, update_checked_at = :at WHERE name = :name", {
        name: row.name,
        sha: changed ? listing.commitSha : null,
        at: this.clock.now().toISOString(),
      });
    }
    return { skills: this.list(), problems };
  }

  async updateReview(name: string): Promise<SkillUpdateReview> {
    const row = this.row(name);
    if (!row.update_sha) throw new ValidationError(`${name} has no update waiting.`);
    return {
      name,
      fromSha: row.commit_sha,
      toSha: row.update_sha,
      diff: await this.adapter.diff(row.source, row.commit_sha, row.update_sha, row.path),
    };
  }

  /** Moves to the commit whose diff you approved; anything newer needs its own review. */
  async approveUpdate(name: string, toSha: string): Promise<InstalledSkill> {
    const row = this.row(name);
    if (row.update_sha !== toSha)
      throw new ValidationError("That isn't the update you reviewed. Check again.");
    // Installing the new commit also removes the old version's folder.
    return this.installAt(row.source, row.path, toSha, row.agents_json, row.enabled);
  }

  forAgent(agent: string): InstalledSkillFolder[] {
    return this.rows()
      .filter((row) => row.enabled && (row.agents_json === "all" || row.agents_json.some((a) => a === agent)))
      .map((row) => ({ name: row.name, dir: this.dirOf(row.name, row.commit_sha) }));
  }

  /** The pinned version of a skill, for the RCA's "Related" list. */
  pinned(name: string): { readonly source: string; readonly commitSha: string } | null {
    const row = this.rows().find((r) => r.name === name);
    return row ? { source: row.source, commitSha: row.commit_sha } : null;
  }

  suggest(runId: string, query: string, reason: string): void {
    this.db.run(
      "INSERT INTO skill_suggestions (run_id, query, reason, created_at) VALUES (:run, :query, :reason, :at)",
      { run: runId, query, reason, at: this.clock.now().toISOString() },
    );
  }

  suggestions(): SkillSuggestion[] {
    return this.db
      .all(
        "SELECT * FROM skill_suggestions WHERE dismissed = 0 ORDER BY created_at DESC LIMIT 50",
        suggestionRow,
        {},
      )
      .map((row) => ({
        id: row.id,
        runId: row.run_id,
        query: row.query,
        reason: row.reason,
        createdAt: row.created_at,
      }));
  }

  dismissSuggestion(id: number): void {
    this.db.run("UPDATE skill_suggestions SET dismissed = 1 WHERE id = :id", { id });
  }

  private async installAt(
    source: string,
    path: string,
    commitSha: string,
    agents: SkillAgents,
    enabled: boolean,
  ): Promise<InstalledSkill> {
    const files = await this.adapter.files(source, commitSha, path);
    const folderId = await this.adapter.folderId(source, commitSha, path);
    return this.store({ source, path, commitSha, folderId, files, agents, enabled });
  }

  /** Writes a skill's files to its pinned folder and records it. Shared by installs from sources and uploads. */
  private async store(skill: {
    readonly source: string;
    readonly path: string;
    readonly commitSha: string;
    readonly folderId: string | null;
    readonly files: readonly SourceFile[];
    readonly agents: SkillAgents;
    readonly enabled: boolean;
  }): Promise<InstalledSkill> {
    const { source, path, commitSha, files } = skill;
    const manifest = files.find((file) => file.path === "SKILL.md");
    const meta = manifest ? readFrontMatter(manifest.content.toString("utf8")) : null;
    if (!meta) {
      throw new ValidationError("SKILL.md needs front matter with a name and a description.", {
        field: "content",
      });
    }
    const name = skillNameSchema.safeParse(meta.name);
    if (!name.success) {
      throw new ValidationError(`"${meta.name}" isn't a usable skill name (lowercase letters, digits, -).`, {
        field: "content",
      });
    }
    const existing = this.rows().find((row) => row.name === name.data);
    if (existing && (existing.source !== source || existing.path !== path)) {
      throw new ConflictError(`A skill named ${name.data} is already installed from ${existing.source}.`);
    }
    const dir = this.dirOf(name.data, commitSha);
    await rm(dir, { recursive: true, force: true });
    for (const file of files) {
      const target = join(dir, file.path);
      await mkdir(dirname(target), { recursive: true });
      // Never executable: an agent runs a bundled script only through Bash and the permission chain.
      await writeFile(target, file.content, { mode: 0o644 });
    }
    this.db.run(
      `INSERT INTO skills (name, source, path, description, commit_sha, folder_id, enabled, agents_json, has_scripts, installed_at)
       VALUES (:name, :source, :path, :description, :sha, :folder, :enabled, :agents, :scripts, :at)
       ON CONFLICT (name) DO UPDATE SET description = excluded.description, commit_sha = excluded.commit_sha,
         folder_id = excluded.folder_id, has_scripts = excluded.has_scripts, installed_at = excluded.installed_at,
         enabled = excluded.enabled, agents_json = excluded.agents_json, update_sha = NULL, update_checked_at = NULL`,
      {
        name: name.data,
        source,
        path,
        description: meta.description,
        sha: commitSha,
        folder: skill.folderId,
        enabled: skill.enabled ? 1 : 0,
        agents: JSON.stringify(skill.agents),
        scripts: files.some((file) => reviewFile(file).script) ? 1 : 0,
        at: this.clock.now().toISOString(),
      },
    );
    // A new version of the same skill replaces the old folder.
    if (existing && existing.commit_sha !== commitSha) {
      await rm(this.dirOf(name.data, existing.commit_sha), { recursive: true, force: true });
    }
    return toDto(this.row(name.data));
  }

  /** Only sources you trust in Settings. */
  private trusted(id: string): { readonly source: string; readonly path: string } {
    const parsed = parseId(id);
    if (!this.sources().includes(parsed.source)) {
      throw new ValidationError(`${parsed.source} isn't one of your skill sources (Settings).`);
    }
    return parsed;
  }

  private dirOf(name: string, commitSha: string): string {
    return join(this.skillsDir, `${name}@${commitSha}`);
  }

  private rows(): SkillRow[] {
    return this.db.all("SELECT * FROM skills ORDER BY name", skillRow, {});
  }

  private row(name: string): SkillRow {
    const row = this.db.get("SELECT * FROM skills WHERE name = :name", skillRow, { name });
    if (!row) throw new NotFoundError(`No installed skill ${name}.`);
    return row;
  }
}
