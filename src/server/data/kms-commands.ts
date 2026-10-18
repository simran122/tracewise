import type { EnvironmentKind } from "../../shared/constants.js";
import type { KmsKeyStatus } from "../../shared/schemas/kms.js";
import type { Command } from "../application/command-bus.js";
import type { KmsService } from "./kms.js";

export class SaveKmsKeyCommand implements Command<KmsKeyStatus> {
  readonly name = "kms.key.save";

  constructor(
    private readonly kms: KmsService,
    private readonly projectId: string,
    private readonly environment: EnvironmentKind,
    private readonly value: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { projectId: this.projectId, environment: this.environment };
  }

  async execute(): Promise<KmsKeyStatus> {
    await this.kms.saveKey(this.projectId, this.environment, this.value);
    return this.kms.status(this.projectId, this.environment);
  }
}

export class ClearKmsKeyCommand implements Command<KmsKeyStatus> {
  readonly name = "kms.key.clear";

  constructor(
    private readonly kms: KmsService,
    private readonly projectId: string,
    private readonly environment: EnvironmentKind,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { projectId: this.projectId, environment: this.environment };
  }

  async execute(): Promise<KmsKeyStatus> {
    await this.kms.clearKey(this.projectId, this.environment);
    return this.kms.status(this.projectId, this.environment);
  }
}
