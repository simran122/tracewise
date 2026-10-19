import type { BitbucketStatus } from "../../shared/schemas/bitbucket.js";
import type { SecretStore } from "../core/keychain.js";

/** The one Keychain account for the Bitbucket access token; the server is its only reader (PLAN §9.5). */
const TOKEN_ACCOUNT = "integrations/bitbucket/token";

/**
 * Your Bitbucket access token, saved once (Settings → Bitbucket) and kept only in the Keychain. The token never
 * appears in argv, logs, events, the API response, or a run.
 */
export class BitbucketCredentialService {
  constructor(private readonly secrets: SecretStore) {}

  async status(): Promise<BitbucketStatus> {
    return { configured: (await this.secrets.get(TOKEN_ACCOUNT)) !== null };
  }

  save(token: string): Promise<void> {
    return this.secrets.set(TOKEN_ACCOUNT, token.trim());
  }

  remove(): Promise<void> {
    return this.secrets.delete(TOKEN_ACCOUNT);
  }

  /** Server-side only. Null when no token is saved. */
  token(): Promise<string | null> {
    return this.secrets.get(TOKEN_ACCOUNT);
  }
}
