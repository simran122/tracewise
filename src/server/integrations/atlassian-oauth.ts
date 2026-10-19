import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  type OAuthClientInformationMixed,
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  type OAuthClientMetadata,
  type OAuthTokens,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { APP_NAME } from "../../shared/constants.js";
import { AtlassianUnavailableError } from "../core/errors.js";
import type { SecretStore } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { UrlOpener } from "../core/url-opener.js";

/** What Tracewise's Jira reads use. A login that doesn't grant all of these is refused. */
export const ATLASSIAN_REQUIRED_SCOPES = [
  "read:jira:agent-interface",
  "search:jira:agent-interface",
  "read:me",
  "offline_access",
] as const;

/**
 * Every read and search scope Atlassian's MCP server publishes, plus identity and `offline_access` (a refresh
 * token). Only the required four isn't enough: Atlassian shows that consent but rejects Accept with
 * `invalid_request` (2026-10-20; also community.developer.atlassian.com/t/103197).
 */
export const ATLASSIAN_READ_SCOPES = [
  ...ATLASSIAN_REQUIRED_SCOPES,
  "read:account",
  "email",
  "read:confluence:agent-interface",
  "search:confluence:agent-interface",
  "search:rovo:agent-interface",
  "search:code:agent-interface",
  "read:all:twg",
  "read:goals:agent-interface",
  "read:projects:agent-interface",
  "read:bitbucket:agent-interface",
  "read:loom:agent-interface",
  "read:talent:agent-interface",
  "read:jira-align:agent-interface",
  "read:teams:agent-interface",
  "read:artifacts:agent-interface",
  "read:capacity-planning:agent-interface",
  "read:focus:agent-interface",
  "read:assets:agent-interface",
] as const;

/**
 * Jira write only (your call, 2026-10-20), for the approved Jira actions of PLAN §9.3; optional, so a login without
 * it still reads. Never `delete:`, `manage:` or another product's `write:`. The token carrying it is not the guard:
 * `AtlassianMcpClient` still calls only its four read tools, and writes only ever go through `JiraActionExecutor`
 * after your Approve, never through the read gateway.
 */
export const ATLASSIAN_JIRA_WRITE_SCOPES = ["write:jira:agent-interface"] as const;

/** What the consent page asks for and the client is registered with. */
export const ATLASSIAN_REQUESTED_SCOPES = [...ATLASSIAN_READ_SCOPES, ...ATLASSIAN_JIRA_WRITE_SCOPES] as const;

/** Where Atlassian sends the browser back after consent (`<dashboard origin><path>`). */
export const JIRA_OAUTH_CALLBACK_PATH = "/api/jira/oauth/callback";

/** Keychain accounts (service `debug-agent`), one place so connect, refresh and disconnect agree. */
export const ATLASSIAN_ACCOUNTS = {
  client: "integrations/atlassian-mcp/client",
  tokens: "integrations/atlassian-mcp/tokens",
  verifier: "integrations/atlassian-mcp/verifier",
  profile: "integrations/atlassian-mcp/profile",
} as const;

const LOGIN_NEEDED = "Your Atlassian login has expired. Reconnect in Settings → Jira.";

/** Tokens plus when they arrived: `expires_in` is relative, and refreshing early avoids parallel 401 refreshes. */
const storedTokensSchema = z.object({ tokens: OAuthTokensSchema, obtainedAt: z.iso.datetime() });
type StoredTokens = z.infer<typeof storedTokensSchema>;

const clientInformationSchema = z.union([OAuthClientInformationFullSchema, OAuthClientInformationSchema]);

const parseStored = <T>(schema: z.ZodType<T>, raw: string | null): T | undefined => {
  if (raw === null) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

export interface OAuthProviderOptions {
  /** From config: `http://localhost:4317/api/jira/oauth/callback` today, a `tracewise://` link in a native app. */
  readonly redirectUrl: string;
}

/**
 * Tracewise's own OAuth client for Atlassian's MCP server (MCP SDK `OAuthClientProvider`). Client registration,
 * tokens and the PKCE verifier live in the `SecretStore` (the Keychain), cached in memory after the first read so a
 * request doesn't spawn `security` each time. This instance is for background reads: it refreshes tokens but never
 * starts a consent flow (`state` / `redirectToAuthorization` refuse); only `forAuthorization` does, for the one flow
 * you started from Settings. Storage and redirect are both injected, so a native app can swap them.
 */
export class KeychainOAuthProvider implements OAuthClientProvider {
  private client: OAuthClientInformationMixed | null | undefined = undefined;
  private stored: StoredTokens | null | undefined = undefined;

  constructor(
    private readonly secrets: SecretStore,
    private readonly options: OAuthProviderOptions,
    private readonly clock: Clock,
  ) {}

  get redirectUrl(): string {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `${APP_NAME} (local)`,
      redirect_uris: [this.options.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // A public client: PKCE instead of a secret (nothing to leak from the app).
      token_endpoint_auth_method: "none",
      scope: ATLASSIAN_REQUESTED_SCOPES.join(" "),
    };
  }

  /**
   * A registration made for other scopes or another redirect reads as none, so the SDK registers again: an
   * Atlassian client is bound to what it was registered with.
   */
  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    this.client ??=
      parseStored(clientInformationSchema, await this.secrets.get(ATLASSIAN_ACCOUNTS.client)) ?? null;
    return this.client && this.isCurrentRegistration(this.client) ? this.client : undefined;
  }

  async saveClientInformation(information: OAuthClientInformationMixed): Promise<void> {
    // Atlassian's registration answer doesn't echo the scope, so it's kept here to notice a change later.
    const stamped: OAuthClientInformationMixed = { ...information, scope: this.clientMetadata.scope };
    await this.secrets.set(ATLASSIAN_ACCOUNTS.client, JSON.stringify(stamped));
    this.client = stamped;
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.loadTokens())?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    // Stored unchanged (incl. the SDK's `issuer`), as the SDK asks, so a refresh token is only sent to its issuer.
    const stored: StoredTokens = { tokens, obtainedAt: this.clock.now().toISOString() };
    await this.secrets.set(ATLASSIAN_ACCOUNTS.tokens, JSON.stringify(stored));
    this.stored = stored;
  }

  /** Background reads never open a consent page: an expired login is reported, and you reconnect in Settings. */
  state(): string {
    throw new AtlassianUnavailableError(LOGIN_NEEDED);
  }

  redirectToAuthorization(): void {
    throw new AtlassianUnavailableError(LOGIN_NEEDED);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.secrets.set(ATLASSIAN_ACCOUNTS.verifier, codeVerifier);
  }

  async codeVerifier(): Promise<string> {
    const verifier = await this.secrets.get(ATLASSIAN_ACCOUNTS.verifier);
    if (verifier === null) throw new AtlassianUnavailableError("No Atlassian sign-in is in progress.");
    return verifier;
  }

  /** The SDK calls this when Atlassian says stored credentials are no longer valid (e.g. a revoked refresh token). */
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    const accounts: Readonly<Record<typeof scope, readonly string[]>> = {
      all: [ATLASSIAN_ACCOUNTS.client, ATLASSIAN_ACCOUNTS.tokens, ATLASSIAN_ACCOUNTS.verifier],
      client: [ATLASSIAN_ACCOUNTS.client],
      tokens: [ATLASSIAN_ACCOUNTS.tokens],
      verifier: [ATLASSIAN_ACCOUNTS.verifier],
      discovery: [],
    };
    for (const account of accounts[scope]) await this.secrets.delete(account);
    if (scope === "all" || scope === "client") this.client = null;
    if (scope === "all" || scope === "tokens") this.stored = null;
  }

  async hasTokens(): Promise<boolean> {
    return (await this.loadTokens()) !== undefined;
  }

  /** True when the access token runs out within `ms` (unknown lifetime counts as fresh; a 401 still refreshes). */
  async expiresWithin(ms: number): Promise<boolean> {
    const stored = await this.loadTokens();
    if (!stored?.tokens.expires_in) return false;
    const expiresAt = Date.parse(stored.obtainedAt) + stored.tokens.expires_in * 1000;
    return expiresAt - this.clock.now().getTime() < ms;
  }

  /** The provider for the one consent flow you started: carries its `state` and opens the browser. */
  forAuthorization(state: string, opener: UrlOpener): OAuthClientProvider {
    return new AuthorizationFlowProvider(this, state, opener);
  }

  /** Disconnect: every Keychain item of this login is deleted. */
  async forget(): Promise<void> {
    await this.invalidateCredentials("all");
  }

  private isCurrentRegistration(client: OAuthClientInformationMixed): boolean {
    const { scope, redirect_uris: redirects } = client as Partial<OAuthClientMetadata>;
    return scope === this.clientMetadata.scope && redirects?.includes(this.redirectUrl) === true;
  }

  private async loadTokens(): Promise<StoredTokens | undefined> {
    this.stored ??=
      parseStored(storedTokensSchema, await this.secrets.get(ATLASSIAN_ACCOUNTS.tokens)) ?? null;
    return this.stored ?? undefined;
  }
}

/**
 * One consent flow. `tokens()` reports none, so the SDK goes to the consent page even when a login exists (that's
 * "Reconnect"); the old login stays until the new tokens are saved, so an abandoned flow changes nothing.
 */
class AuthorizationFlowProvider implements OAuthClientProvider {
  constructor(
    private readonly base: KeychainOAuthProvider,
    private readonly flowState: string,
    private readonly opener: UrlOpener,
  ) {}

  get redirectUrl(): string {
    return this.base.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.base.clientMetadata;
  }

  state(): string {
    return this.flowState;
  }

  clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return this.base.clientInformation();
  }

  saveClientInformation(information: OAuthClientInformationMixed): Promise<void> {
    return this.base.saveClientInformation(information);
  }

  tokens(): undefined {
    return undefined;
  }

  saveTokens(tokens: OAuthTokens): Promise<void> {
    return this.base.saveTokens(tokens);
  }

  redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    return this.opener.open(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): Promise<void> {
    return this.base.saveCodeVerifier(codeVerifier);
  }

  codeVerifier(): Promise<string> {
    return this.base.codeVerifier();
  }

  /** A rejected registration is re-made; the existing login's tokens aren't this flow's to delete. */
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "client") await this.base.invalidateCredentials("client");
  }
}
