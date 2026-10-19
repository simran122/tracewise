import { ValidationError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { DataSourceService } from "../data/data-source-service.js";
import type { KmsService } from "../data/kms.js";
import type { ProjectCredentialService } from "./project-credentials.js";
import type { DataSourceStore } from "../persistence/data-source-store.js";
import type { ProjectStore, RunEventLog, RunStore } from "../persistence/stores.js";
import type { LeadSessions } from "./lead-sessions.js";
import type { RunManager } from "./run-manager.js";

export interface ProjectRemoverDeps {
  readonly projects: ProjectStore;
  readonly runStore: RunStore;
  readonly runs: Pick<RunManager, "isActive">;
  readonly dataSources: Pick<DataSourceService, "remove">;
  readonly dataSourceStore: Pick<DataSourceStore, "list">;
  readonly kms: Pick<KmsService, "removeProject">;
  readonly credentials: Pick<ProjectCredentialService, "removeAllFor">;
  readonly leadSessions: Pick<LeadSessions, "close">;
  readonly events: Pick<RunEventLog, "forget">;
  readonly logger: Logger;
}

/**
 * Deletes a project and everything it owns: its runs (with events and approvals), its data sources and their saved
 * credentials (from the Keychain), and its KMS key and approved hosts. Refuses while a run of the project is active.
 */
export class ProjectRemover {
  constructor(private readonly deps: ProjectRemoverDeps) {}

  /** False when the project doesn't exist. Throws when a run of it is still active. */
  async remove(projectId: string): Promise<boolean> {
    const project = this.deps.projects.get(projectId);
    if (!project) return false;

    const runIds = this.deps.runStore.idsForProject(projectId);
    if (runIds.some((id) => this.deps.runs.isActive(id)))
      throw new ValidationError("Stop the project's running run before deleting it.");

    for (const id of runIds) {
      this.deps.runStore.delete(id);
      this.deps.leadSessions.close(id);
      this.deps.events.forget(id);
    }
    for (const source of this.deps.dataSourceStore.list(projectId)) {
      await this.deps.dataSources.remove(projectId, source.environment, source.id);
    }
    await this.deps.kms.removeProject(
      projectId,
      project.toDto().environments.map((environment) => environment.kind),
    );
    await this.deps.credentials.removeAllFor(projectId);
    this.deps.projects.delete(projectId);
    this.deps.logger.info("Project deleted", { projectId, runs: runIds.length });
    return true;
  }
}
