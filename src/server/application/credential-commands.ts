import type { AddCredential, ProjectCredentialDto } from "../../shared/schemas/credential.js";
import type { Command } from "./command-bus.js";
import type { ProjectCredentialService } from "./project-credentials.js";

/** Audited with the environment, label and kind — never the token, password or username (PLAN §9.5). */
export class AddCredentialCommand implements Command<ProjectCredentialDto> {
  readonly name = "credential.add";
  private saved: ProjectCredentialDto | null = null;

  constructor(
    private readonly credentials: ProjectCredentialService,
    private readonly projectId: string,
    private readonly request: AddCredential,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return {
      projectId: this.projectId,
      environment: this.request.environment,
      label: this.request.label,
      kind: this.request.kind,
      ...(this.saved ? { id: this.saved.id } : {}),
    };
  }

  async execute(): Promise<ProjectCredentialDto> {
    this.saved = await this.credentials.add(this.projectId, this.request);
    return this.saved;
  }
}

export class RemoveCredentialCommand implements Command<void> {
  readonly name = "credential.remove";

  constructor(
    private readonly credentials: ProjectCredentialService,
    private readonly projectId: string,
    private readonly id: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { projectId: this.projectId, id: this.id };
  }

  execute(): Promise<void> {
    return this.credentials.remove(this.projectId, this.id);
  }
}

/** Clears a login's recipe from its card; an agent proposes a new one on a later run. */
export class ClearLoginRecipeCommand implements Command<ProjectCredentialDto> {
  readonly name = "credential.clearLoginRecipe";

  constructor(
    private readonly credentials: ProjectCredentialService,
    private readonly projectId: string,
    private readonly id: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { projectId: this.projectId, id: this.id };
  }

  execute(): ProjectCredentialDto {
    return this.credentials.saveLoginRecipe(this.projectId, this.id, null);
  }
}
