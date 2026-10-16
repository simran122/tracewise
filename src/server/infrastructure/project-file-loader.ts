import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { projectSchema } from "../../shared/schemas/project.js";
import { ValidationError } from "../core/errors.js";
import { Project } from "../domain/project/project.js";

/** Loads a project definition file (JSON). Relative repo paths resolve against the file's directory. */
export class ProjectFileLoader {
  async load(filePath: string): Promise<Project> {
    const absoluteFile = resolve(filePath);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(absoluteFile, "utf8")) as unknown;
    } catch (error: unknown) {
      throw new ValidationError(`Cannot read project file ${absoluteFile}`, { cause: error });
    }
    const parsed = projectSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(`Invalid project file:\n${z.prettifyError(parsed.error)}`);

    const baseDir = dirname(absoluteFile);
    const repos = parsed.data.repos.map((repo) => ({
      ...repo,
      localPath: isAbsolute(repo.localPath) ? repo.localPath : resolve(baseDir, repo.localPath),
    }));
    await Promise.all(repos.map((repo) => this.assertDirectory(repo.id, repo.localPath)));
    return new Project({ ...parsed.data, repos });
  }

  private async assertDirectory(repoId: string, path: string): Promise<void> {
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) throw new ValidationError(`Repo "${repoId}" path is not a directory: ${path}`);
  }
}
