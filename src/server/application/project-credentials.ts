import { z } from "zod";
import { ENVIRONMENT_KINDS, type EnvironmentKind } from "../../shared/constants.js";
import {
  type AddCredential,
  type LoginRecipe,
  type ProjectCredentialDto,
  credentialKindSchema,
  loginRecipeSchema,
} from "../../shared/schemas/credential.js";
import { uniqueSlug } from "../../shared/slug.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { SecretStore } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { Database } from "../persistence/database.js";

/** One Keychain account per credential. Separate from data sources' and SSH keys' accounts. */
const account = (id: string): string => `project-credentials/${id}/secret`;

const credentialRow = z.object({
  id: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  label: z.string(),
  kind: credentialKindSchema,
  username: z.string().nullable(),
  host: z.string().nullable(),
  login_json: z.string().nullable(),
  created_at: z.string(),
});

/** A credential's secret (token or password) for a tool to use — never returned to an agent (PLAN §9.5). */
export interface CredentialSecret {
  readonly kind: ProjectCredentialDto["kind"];
  readonly username?: string;
  readonly secret: string;
}

/**
 * App credentials an agent may use during a run, scoped to a project + environment: an API token, or an
 * email/username + password login. The secret lives only in the Keychain; the row keeps its label, kind and
 * (for a login) username. Added and removed from the project editor — never pasted into a chat.
 */
export class ProjectCredentialService {
  constructor(
    private readonly db: Database,
    private readonly secrets: SecretStore,
    private readonly clock: Clock,
  ) {}

  list(projectId: string): ProjectCredentialDto[] {
    return this.db
      .all(
        "SELECT * FROM project_credentials WHERE project_id = :projectId ORDER BY environment, label",
        credentialRow,
        { projectId },
      )
      .map(toDto);
  }

  /** One environment's credentials (what a run in it may use). */
  forEnvironment(projectId: string, environment: EnvironmentKind): ProjectCredentialDto[] {
    return this.list(projectId).filter((credential) => credential.environment === environment);
  }

  async add(projectId: string, request: AddCredential): Promise<ProjectCredentialDto> {
    const taken = new Set(this.list(projectId).map((credential) => credential.id));
    const id = uniqueSlug(`${request.environment}-${request.label}`, taken);
    if (!id) throw new ValidationError("Use at least one letter or digit in the label.", { field: "label" });
    const username = request.kind === "login" ? request.username : null;
    const secret = request.kind === "login" ? request.password : request.token;
    await this.secrets.set(account(id), secret);
    this.db.run(
      `INSERT INTO project_credentials (id, project_id, environment, label, kind, username, host, created_at)
       VALUES (:id, :projectId, :environment, :label, :kind, :username, :host, :now)`,
      {
        id,
        projectId,
        environment: request.environment,
        label: request.label,
        kind: request.kind,
        username,
        host: request.host ?? null,
        now: this.clock.now().toISOString(),
      },
    );
    return this.require(projectId, id);
  }

  async remove(projectId: string, id: string): Promise<void> {
    this.require(projectId, id);
    await this.secrets.delete(account(id));
    this.db.run("DELETE FROM project_credentials WHERE id = :id AND project_id = :projectId", {
      id,
      projectId,
    });
  }

  /** Removes every credential of a project (used when the project is deleted). */
  async removeAllFor(projectId: string): Promise<void> {
    for (const credential of this.list(projectId)) await this.secrets.delete(account(credential.id));
    this.db.run("DELETE FROM project_credentials WHERE project_id = :projectId", { projectId });
  }

  /** Saves (or, with null, clears) a login's recipe. Only a `login` credential has one. */
  saveLoginRecipe(projectId: string, id: string, recipe: LoginRecipe | null): ProjectCredentialDto {
    if (this.require(projectId, id).kind !== "login")
      throw new ValidationError("Only a login credential has a login recipe.");
    this.db.run(
      "UPDATE project_credentials SET login_json = :login WHERE id = :id AND project_id = :projectId",
      {
        id,
        projectId,
        login: recipe ? JSON.stringify(loginRecipeSchema.parse(recipe)) : null,
      },
    );
    return this.require(projectId, id);
  }

  /**
   * Server-side only, for the tool that uses a credential: only this project's and environment's. Null when it or its
   * secret is gone.
   */
  async secretFor(
    projectId: string,
    environment: EnvironmentKind,
    id: string,
  ): Promise<CredentialSecret | null> {
    const row = this.db.get(
      "SELECT * FROM project_credentials WHERE id = :id AND project_id = :projectId AND environment = :environment",
      credentialRow,
      { id, projectId, environment },
    );
    if (!row) return null;
    const secret = await this.secrets.get(account(id));
    if (secret === null) return null;
    return { kind: row.kind, ...(row.username ? { username: row.username } : {}), secret };
  }

  private require(projectId: string, id: string): ProjectCredentialDto {
    const row = this.db.get(
      "SELECT * FROM project_credentials WHERE id = :id AND project_id = :projectId",
      credentialRow,
      { id, projectId },
    );
    if (!row) throw new NotFoundError(`No credential ${id} in project ${projectId}.`);
    return toDto(row);
  }
}

/** A stored recipe that no longer parses is treated as none: an agent proposes a new one. */
const parseRecipe = (json: string | null): LoginRecipe | null => {
  if (json === null) return null;
  const parsed = loginRecipeSchema.safeParse(JSON.parse(json));
  return parsed.success ? parsed.data : null;
};

const toDto = (row: z.infer<typeof credentialRow>): ProjectCredentialDto => {
  const login = row.kind === "login" ? parseRecipe(row.login_json) : null;
  return {
    id: row.id,
    environment: row.environment,
    label: row.label,
    kind: row.kind,
    ...(row.username ? { username: row.username } : {}),
    ...(row.host ? { host: row.host } : {}),
    ...(login ? { login } : {}),
    createdAt: row.created_at,
  };
};
