import type {
  InstallSkillRequest,
  InstalledSkill,
  UpdateSkillRequest,
  UploadSkillRequest,
} from "../../shared/schemas/skills.js";
import type { Command } from "../application/command-bus.js";
import type { SkillCatalog } from "./skill-catalog.js";

/** Audited with the source, folder and the exact commit you reviewed. */
export class InstallSkillCommand implements Command<InstalledSkill> {
  readonly name = "skill.install";

  constructor(
    private readonly catalog: SkillCatalog,
    private readonly request: InstallSkillRequest,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { id: this.request.id, commitSha: this.request.commitSha, agents: this.request.agents };
  }

  execute(): Promise<InstalledSkill> {
    return this.catalog.install(this.request);
  }
}

/** Your own SKILL.md from a file; audited with its name and content hash, never the content. */
export class UploadSkillCommand implements Command<InstalledSkill> {
  readonly name = "skill.upload";
  private installed: InstalledSkill | null = null;

  constructor(
    private readonly catalog: SkillCatalog,
    private readonly request: UploadSkillRequest,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return {
      bytes: Buffer.byteLength(this.request.content, "utf8"),
      agents: this.request.agents,
      ...(this.installed ? { skill: this.installed.name, contentHash: this.installed.commitSha } : {}),
    };
  }

  async execute(): Promise<InstalledSkill> {
    this.installed = await this.catalog.upload(this.request);
    return this.installed;
  }
}

export class ChangeSkillCommand implements Command<InstalledSkill> {
  readonly name = "skill.change";

  constructor(
    private readonly catalog: SkillCatalog,
    private readonly skill: string,
    private readonly change: UpdateSkillRequest,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { skill: this.skill, ...this.change };
  }

  execute(): InstalledSkill {
    return this.catalog.update(this.skill, this.change);
  }
}

export class RemoveSkillCommand implements Command<void> {
  readonly name = "skill.remove";

  constructor(
    private readonly catalog: SkillCatalog,
    private readonly skill: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { skill: this.skill };
  }

  execute(): Promise<void> {
    return this.catalog.remove(this.skill);
  }
}

/** You approved the diff from the pinned commit to `toSha`. */
export class ApproveSkillUpdateCommand implements Command<InstalledSkill> {
  readonly name = "skill.update";

  constructor(
    private readonly catalog: SkillCatalog,
    private readonly skill: string,
    private readonly toSha: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { skill: this.skill, toSha: this.toSha };
  }

  execute(): Promise<InstalledSkill> {
    return this.catalog.approveUpdate(this.skill, this.toSha);
  }
}
