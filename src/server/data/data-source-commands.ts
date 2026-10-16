import type { EnvironmentKind } from "../../shared/constants.js";
import { type DataSourceDto, type LogTarget, logTargetId } from "../../shared/schemas/data-source.js";
import type { Command } from "../application/command-bus.js";
import type { DataSourceService } from "./data-source-service.js";

interface SourceRef {
  readonly projectId: string;
  readonly environment: EnvironmentKind;
  readonly id: string;
}

/** Saving a credential is audited by source and field only; the value is never recorded. */
export class SaveCredentialCommand implements Command<DataSourceDto> {
  readonly name = "dataSource.credential.save";

  constructor(
    private readonly service: DataSourceService,
    private readonly ref: SourceRef,
    private readonly field: string,
    private readonly value: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { ...this.ref, field: this.field };
  }

  execute(): Promise<DataSourceDto> {
    return this.service.saveCredential(
      this.ref.projectId,
      this.ref.environment,
      this.ref.id,
      this.field,
      this.value,
    );
  }
}

export class ClearCredentialCommand implements Command<DataSourceDto> {
  readonly name = "dataSource.credential.clear";

  constructor(
    private readonly service: DataSourceService,
    private readonly ref: SourceRef,
    private readonly field: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { ...this.ref, field: this.field };
  }

  execute(): Promise<DataSourceDto> {
    return this.service.clearCredential(this.ref.projectId, this.ref.environment, this.ref.id, this.field);
  }
}

export class RemoveDataSourceCommand implements Command<void> {
  readonly name = "dataSource.remove";

  constructor(
    private readonly service: DataSourceService,
    private readonly ref: SourceRef,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { ...this.ref };
  }

  execute(): Promise<void> {
    return this.service.remove(this.ref.projectId, this.ref.environment, this.ref.id);
  }
}

/** Trusting a server's host key is a security decision: audited with the fingerprint. */
export class PinHostKeyCommand implements Command<DataSourceDto> {
  readonly name = "dataSource.hostKey.pin";

  constructor(
    private readonly service: DataSourceService,
    private readonly ref: SourceRef,
    private readonly fingerprint: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { ...this.ref, fingerprint: this.fingerprint };
  }

  execute(): DataSourceDto {
    return this.service.pinHostKey(this.ref.projectId, this.ref.environment, this.ref.id, this.fingerprint);
  }
}

/** Which logs agents may read on a server. */
export class SaveLogTargetsCommand implements Command<DataSourceDto> {
  readonly name = "dataSource.logTargets.save";

  constructor(
    private readonly service: DataSourceService,
    private readonly ref: SourceRef,
    private readonly targets: readonly LogTarget[],
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { ...this.ref, targets: this.targets.map(logTargetId) };
  }

  execute(): DataSourceDto {
    return this.service.setLogTargets(this.ref.projectId, this.ref.environment, this.ref.id, this.targets);
  }
}
