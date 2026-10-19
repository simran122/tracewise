import { randomBytes, timingSafeEqual } from "node:crypto";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import type { JiraConnection, JiraOAuthCallbackQuery } from "../../shared/schemas/jira.js";
import { AtlassianUnavailableError, ValidationError, errorMessage } from "../core/errors.js";
import type { SecretStore } from "../core/keychain.js";
import type { Logger } from "../core/logger.js";
import type { Clock } from "../core/system.js";
import type { UrlOpener } from "../core/url-opener.js";
import type { AtlassianTools } from "./atlassian-mcp-client.js";
import {
  ATLASSIAN_ACCOUNTS,
  ATLASSIAN_JIRA_WRITE_SCOPES,
  ATLASSIAN_REQUESTED_SCOPES,
  ATLASSIAN_REQUIRED_SCOPES,
  type KeychainOAuthProvider,
} from "./atlassian-oauth.js";
import { parseUserInfo } from "./atlassian-payloads.js";

/** Long enough to read a consent page, short enough that a stray link stops working soon. */
const STATE_TTL_MS = 10 * 60_000;

const START_AGAIN = "Start again from Settings → Jira.";

/**
 * The `state` of the one consent flow in progress: random, single-use, short-lived. It is what proves a callback
 * belongs to a flow you started — the browser coming back may not carry the dashboard's session cookie (another
 * default browser, and the cookie is `SameSite=Strict` anyway). A new flow replaces the old one, because the PKCE
 * verifier is per flow.
 */
export class PendingAuthorization {
  private pending: { readonly state: string; readonly expiresAt: number } | null = null;

  constructor(private readonly clock: Clock) {}

  issue(): string {
    const state = randomBytes(32).toString("base64url");
    this.pending = { state, expiresAt: this.clock.now().getTime() + STATE_TTL_MS };
    return state;
  }

  /** Accepts the state once; missing, unknown, reused (consumed) and expired states are refused. */
  consume(state: string | undefined): void {
    if (!state)
      throw new ValidationError(`The Atlassian sign-in came back without its state. ${START_AGAIN}`);
    const pending = this.pending;
    if (!pending || !sameSecret(pending.state, state)) {
      throw new ValidationError(
        `This Atlassian sign-in link isn't valid (already used, or replaced by a newer one). ${START_AGAIN}`,
      );
    }
    this.pending = null;
    if (this.clock.now().getTime() > pending.expiresAt) {
      throw new ValidationError(`The Atlassian sign-in took longer than 10 minutes. ${START_AGAIN}`);
    }
  }
}

const sameSecret = (expected: string, given: string): boolean => {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * What Settings shows about the login; kept with the tokens so disconnect removes it too. `jiraWrite` is recorded
 * when the grant arrives: a refresh answer may leave `scope` out, so the tokens can't tell later.
 */
const profileSchema = z.object({
  site: z.string().optional(),
  accountEmail: z.string().optional(),
  jiraWrite: z.boolean().optional(),
});
type Profile = z.infer<typeof profileSchema>;

const hostOf = (url: string): string | undefined => (URL.canParse(url) ? new URL(url).host : undefined);

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

export type JiraConnectionListener = (status: JiraConnection) => void;

export interface AtlassianConnectionDeps {
  readonly provider: KeychainOAuthProvider;
  readonly tools: AtlassianTools;
  readonly secrets: SecretStore;
  readonly opener: UrlOpener;
  readonly serverUrl: URL;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Test seam for discovery, registration and the token exchange; the global `fetch` otherwise. */
  readonly fetch?: FetchLike | undefined;
}

/**
 * Tracewise's own Atlassian login (OAuth 2.1, dynamic client registration, PKCE S256, public client).
 * `connect` opens Atlassian's consent page; `complete` takes the browser's return; `disconnect` deletes every
 * Keychain item. Listeners (the dashboard stream) hear each change, so Settings updates without polling.
 */
export class AtlassianConnection {
  private readonly pending: PendingAuthorization;
  private readonly listeners = new Set<JiraConnectionListener>();
  private profile: Profile | null | undefined = undefined;
  /** Why the last flow failed; cleared by the next success or disconnect. */
  private lastError: string | null = null;

  constructor(private readonly deps: AtlassianConnectionDeps) {
    this.pending = new PendingAuthorization(deps.clock);
  }

  async status(): Promise<JiraConnection> {
    const connected = await this.deps.provider.hasTokens();
    const profile = connected ? await this.loadProfile() : {};
    return {
      connected,
      jiraWrite: profile.jiraWrite === true,
      ...(profile.site ? { site: profile.site } : {}),
      ...(profile.accountEmail ? { accountEmail: profile.accountEmail } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  isConnected(): Promise<boolean> {
    return this.deps.provider.hasTokens();
  }

  subscribe(listener: JiraConnectionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Registers Tracewise with Atlassian if needed and opens the consent page (its scopes, PKCE, state). */
  async connect(): Promise<void> {
    const state = this.pending.issue();
    try {
      const result = await auth(this.deps.provider.forAuthorization(state, this.deps.opener), {
        serverUrl: this.deps.serverUrl,
        // Exactly Tracewise's scopes, never what a server header or metadata suggests.
        scope: ATLASSIAN_REQUESTED_SCOPES.join(" "),
        ...(this.deps.fetch ? { fetchFn: this.deps.fetch } : {}),
      });
      if (result !== "REDIRECT") throw new Error("Atlassian didn't ask for consent");
    } catch (error: unknown) {
      throw new AtlassianUnavailableError(`Couldn't start the Atlassian sign-in: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  /** The browser came back from Atlassian. Throws (with a message for the page) unless it's your flow and it worked. */
  async complete(query: JiraOAuthCallbackQuery): Promise<void> {
    // Before anything else: a callback that isn't for your flow changes nothing, not even the status.
    this.pending.consume(query.state);
    try {
      if (query.error) {
        throw new ValidationError(`Atlassian didn't connect: ${query.error_description ?? query.error}.`);
      }
      if (!query.code) throw new ValidationError("Atlassian sent no authorization code.");
      await auth(this.deps.provider.forAuthorization("", this.deps.opener), {
        serverUrl: this.deps.serverUrl,
        authorizationCode: query.code,
        ...(this.deps.fetch ? { fetchFn: this.deps.fetch } : {}),
      });
      const jiraWrite = await this.checkGrantedScopes();
      await this.deps.tools.reset();
      await this.saveProfile(jiraWrite);
      this.lastError = null;
    } catch (error: unknown) {
      this.lastError = errorMessage(error);
      throw error;
    } finally {
      await this.deps.secrets.delete(ATLASSIAN_ACCOUNTS.verifier);
      await this.publish();
    }
  }

  async disconnect(): Promise<void> {
    await this.deps.provider.forget();
    await this.deps.secrets.delete(ATLASSIAN_ACCOUNTS.profile);
    await this.deps.tools.reset();
    this.profile = null;
    this.lastError = null;
    await this.publish();
  }

  /**
   * Atlassian may grant less (or other) than asked. Anything not asked for (`delete:jira`, another product's
   * `write:`) and any missing scope the Jira reads need are reported by name and the tokens are dropped, so such a
   * grant is never used. Optional scopes left out (no Loom on the site, no Jira write) are fine.
   * @returns whether Jira write was granted.
   */
  private async checkGrantedScopes(): Promise<boolean> {
    const granted = (await this.deps.provider.tokens())?.scope;
    if (granted === undefined) return true; // RFC 6749 §5.1: no scope in the answer means the requested ones
    const grantedSet = new Set(granted.split(/\s+/).filter(Boolean));
    const requested = new Set<string>(ATLASSIAN_REQUESTED_SCOPES);
    const missing = ATLASSIAN_REQUIRED_SCOPES.filter((scope) => !grantedSet.has(scope));
    const extra = [...grantedSet].filter((scope) => !requested.has(scope));
    if (missing.length === 0 && extra.length === 0) {
      return ATLASSIAN_JIRA_WRITE_SCOPES.every((scope) => grantedSet.has(scope));
    }
    await this.deps.provider.invalidateCredentials("tokens");
    const parts = [
      missing.length > 0 ? `didn't grant ${missing.join(", ")}` : "",
      extra.length > 0 ? `granted unrequested ${extra.join(", ")}` : "",
    ].filter(Boolean);
    throw new ValidationError(
      `Atlassian ${parts.join(" and ")}. Tracewise only connects with the scopes it asks for.`,
    );
  }

  /** Site and email for Settings. A failure here doesn't undo the login; the row just shows less. */
  private async saveProfile(jiraWrite: boolean): Promise<void> {
    try {
      const [site, me] = await Promise.all([
        this.deps.tools.site(),
        this.deps.tools.call("atlassianUserInfo", {}).then(parseUserInfo),
      ]);
      const profile: Profile = { site: hostOf(site.url) ?? site.name, accountEmail: me.email, jiraWrite };
      await this.deps.secrets.set(ATLASSIAN_ACCOUNTS.profile, JSON.stringify(profile));
      this.profile = profile;
    } catch (error: unknown) {
      this.deps.logger.warn("Connected to Atlassian but couldn't read the site or account", {
        error: errorMessage(error),
      });
      this.profile = { jiraWrite };
      await this.deps.secrets.set(ATLASSIAN_ACCOUNTS.profile, JSON.stringify(this.profile));
    }
  }

  private async loadProfile(): Promise<Profile> {
    if (this.profile === undefined) {
      const raw = await this.deps.secrets.get(ATLASSIAN_ACCOUNTS.profile);
      this.profile = raw === null ? null : (profileSchema.safeParse(parseJson(raw)).data ?? null);
    }
    return this.profile ?? {};
  }

  private async publish(): Promise<void> {
    const status = await this.status();
    for (const listener of this.listeners) listener(status);
  }
}
