import type { Command } from "../application/command-bus.js";
import type { BitbucketCredentialService } from "./bitbucket-credential.js";

/** Audited as "a token was saved" — never the token itself (PLAN §9.5). */
export class SaveBitbucketTokenCommand implements Command<void> {
  readonly name = "bitbucket.saveToken";

  constructor(
    private readonly credentials: BitbucketCredentialService,
    private readonly token: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { saved: true };
  }

  execute(): Promise<void> {
    return this.credentials.save(this.token);
  }
}

export class RemoveBitbucketTokenCommand implements Command<void> {
  readonly name = "bitbucket.removeToken";

  constructor(private readonly credentials: BitbucketCredentialService) {}

  get audit(): Readonly<Record<string, unknown>> {
    return {};
  }

  execute(): Promise<void> {
    return this.credentials.remove();
  }
}
