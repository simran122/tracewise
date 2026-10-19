import type { EnvironmentKind } from "../../../shared/constants.js";
import type { EnvironmentDto, ProjectDto, RepoDto } from "../../../shared/schemas/project.js";
import { NotFoundError } from "../../core/errors.js";

/** Aggregate root for a project: its repos and environments. Repo paths are absolute. */
export class Project {
  private readonly reposById: ReadonlyMap<string, RepoDto>;
  private readonly environmentsByKind: ReadonlyMap<EnvironmentKind, EnvironmentDto>;

  constructor(private readonly dto: ProjectDto) {
    this.reposById = new Map(dto.repos.map((repo) => [repo.id, repo]));
    this.environmentsByKind = new Map(dto.environments.map((env) => [env.kind, env]));
  }

  get id(): string {
    return this.dto.id;
  }

  get name(): string {
    return this.dto.name;
  }

  get repos(): readonly RepoDto[] {
    return this.dto.repos;
  }

  /** Bitbucket workspace slug for this project's pipelines, if set. */
  get bitbucketWorkspace(): string | undefined {
    return this.dto.bitbucketWorkspace;
  }

  /** The repo marked `primary`, else the first one. Triage runs with this as `cwd`. */
  get primaryRepo(): RepoDto {
    const primary = this.dto.repos.find((repo) => repo.primary) ?? this.dto.repos[0];
    if (!primary) throw new NotFoundError(`Project "${this.id}" has no repos`);
    return primary;
  }

  repo(repoId: string): RepoDto {
    const repo = this.reposById.get(repoId);
    if (!repo) throw new NotFoundError(`Project "${this.id}" has no repo "${repoId}"`);
    return repo;
  }

  hasRepo(repoId: string): boolean {
    return this.reposById.has(repoId);
  }

  environment(kind: EnvironmentKind): EnvironmentDto {
    const env = this.environmentsByKind.get(kind);
    if (!env) throw new NotFoundError(`Project "${this.id}" has no ${kind} environment`);
    return env;
  }

  /** Paths of every repo except `repoId`, for read-only cross-repo tracing via --add-dir. */
  siblingRepoPaths(repoId: string): string[] {
    return this.dto.repos.filter((repo) => repo.id !== repoId).map((repo) => repo.localPath);
  }

  toDto(): ProjectDto {
    return this.dto;
  }
}
