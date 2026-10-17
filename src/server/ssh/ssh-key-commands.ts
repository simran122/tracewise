import type { ImportSshKeyRequest, SaveSshKeyRequest, SshKeyDto } from "../../shared/schemas/ssh-key.js";
import type { Command } from "../application/command-bus.js";
import type { SshKeyService } from "./ssh-keys.js";

/** Audited with the name, how it arrived and its public fingerprint; never the key or passphrase. */
export class SaveSshKeyCommand implements Command<SshKeyDto> {
  readonly name = "sshKey.save";
  private saved: SshKeyDto | null = null;

  constructor(
    private readonly keys: SshKeyService,
    private readonly request:
      | { readonly via: "paste"; readonly body: SaveSshKeyRequest }
      | { readonly via: "import"; readonly body: ImportSshKeyRequest },
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return {
      keyName: this.request.body.name,
      via: this.request.via,
      ...(this.request.via === "import" ? { file: this.request.body.file } : {}),
      ...(this.saved ? { id: this.saved.id, fingerprint: this.saved.fingerprint } : {}),
    };
  }

  async execute(): Promise<SshKeyDto> {
    this.saved =
      this.request.via === "paste"
        ? await this.keys.save(this.request.body)
        : await this.keys.importFile(this.request.body);
    return this.saved;
  }
}

export class DefaultSshKeyCommand implements Command<SshKeyDto> {
  readonly name = "sshKey.default";

  constructor(
    private readonly keys: SshKeyService,
    private readonly id: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { id: this.id };
  }

  execute(): SshKeyDto {
    return this.keys.setDefault(this.id);
  }
}

export class RemoveSshKeyCommand implements Command<void> {
  readonly name = "sshKey.remove";

  constructor(
    private readonly keys: SshKeyService,
    private readonly id: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { id: this.id };
  }

  execute(): Promise<void> {
    return this.keys.remove(this.id);
  }
}
