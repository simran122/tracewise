import { createHash, randomBytes } from "node:crypto";
import type {
  AuthState,
  AuthenticationResponse,
  PasskeySummary,
  RegistrationResponse,
} from "../../shared/schemas/auth.js";
import {
  ConflictError,
  NotFoundError,
  TooManyAttemptsError,
  UnauthenticatedError,
  ValidationError,
} from "../core/errors.js";
import type { Clock } from "../core/system.js";
import type { AccountStore } from "../persistence/account-store.js";
import type { CeremonyOptions, PasskeyCeremonies } from "./passkey-ceremonies.js";
import type { PasswordHasher } from "./password-hasher.js";
import type { SignInThrottle } from "./sign-in-throttle.js";

export const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 86_400_000;
const CHALLENGE_MS = 5 * 60_000;

const newToken = (): string => randomBytes(32).toString("base64url");
const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

interface PendingChallenge {
  readonly challenge: string;
  readonly expiresAt: number;
}

/**
 * The single local account: password (backup) and Touch ID passkeys. Sessions are random 256-bit tokens in an
 * HttpOnly cookie; only their SHA-256 is stored. Failed sign-ins are throttled.
 */
export class AuthService {
  /** Registration challenges by session (hash), sign-in challenges by a one-time id. Short-lived, in memory. */
  private readonly registrations = new Map<string, PendingChallenge>();
  private readonly signIns = new Map<string, PendingChallenge>();

  constructor(
    private readonly store: AccountStore,
    private readonly hasher: PasswordHasher,
    private readonly passkeys: PasskeyCeremonies,
    private readonly throttle: SignInThrottle,
    private readonly clock: Clock,
  ) {}

  isSignedIn(token: string | null): boolean {
    return token !== null && this.store.hasSession(hashToken(token), this.clock.now());
  }

  state(token: string | null): AuthState {
    const account = this.store.account();
    const passkeys = this.store.passkeySummaries();
    return {
      setupRequired: account === null,
      passkeySignIn: passkeys.length > 0,
      user: account && this.isSignedIn(token) ? { username: account.username, passkeys } : null,
    };
  }

  /** First visit only: creates the account and signs in. */
  async setup(username: string, password: string): Promise<string> {
    if (this.store.account()) throw new ConflictError("The account already exists. Sign in instead.");
    const passwordHash = await this.hasher.hash(password);
    this.store.createAccount(
      { username, passwordHash, webauthnUserId: randomBytes(32).toString("base64url") },
      this.clock.now(),
    );
    return this.startSession();
  }

  async signInWithPassword(username: string, password: string): Promise<string> {
    this.assertNotLocked();
    const account = this.store.account();
    // Always hash with the same cost, so a wrong username takes as long as a wrong password.
    const ok = account
      ? (await this.hasher.verify(password, account.passwordHash)) && account.username === username
      : await this.hasher.verify(password, await this.dummyHash()).then(() => false);
    return this.finishSignIn(ok);
  }

  async passkeySignInOptions(): Promise<{ readonly challengeId: string } & CeremonyOptions> {
    this.assertNotLocked();
    const allowed = this.store.passkeys();
    if (allowed.length === 0)
      throw new NotFoundError("No Touch ID passkey is set up yet. Use your password.");
    const ceremony = await this.passkeys.authenticationOptions(allowed);
    const challengeId = newToken();
    this.signIns.set(challengeId, this.pending(ceremony.options.challenge));
    return { challengeId, options: ceremony.options };
  }

  async signInWithPasskey(challengeId: string, response: AuthenticationResponse): Promise<string> {
    this.assertNotLocked();
    const challenge = this.take(this.signIns, challengeId);
    const passkey = this.store.passkey(response.id);
    const verified =
      challenge && passkey ? await this.passkeys.verifyAuthentication(response, challenge, passkey) : null;
    if (verified && passkey) this.store.recordPasskeyUse(passkey.id, verified.newCounter, this.clock.now());
    return this.finishSignIn(verified !== null);
  }

  signOut(token: string | null): void {
    if (token) this.store.deleteSession(hashToken(token));
  }

  /** Changing the password signs out every other browser; returns this browser's new session. */
  async changePassword(token: string, currentPassword: string, newPassword: string): Promise<string> {
    const account = this.requireAccount(token);
    if (!(await this.hasher.verify(currentPassword, account.passwordHash))) {
      throw new ValidationError("The current password is wrong.");
    }
    this.store.setPasswordHash(await this.hasher.hash(newPassword), this.clock.now());
    this.store.deleteAllSessions();
    return this.startSession();
  }

  async passkeyRegistrationOptions(token: string): Promise<CeremonyOptions> {
    const account = this.requireAccount(token);
    const ceremony = await this.passkeys.registrationOptions({
      userName: account.username,
      userId: account.webauthnUserId,
      exclude: this.store.passkeys(),
    });
    this.registrations.set(hashToken(token), this.pending(ceremony.options.challenge));
    return ceremony;
  }

  async registerPasskey(
    token: string,
    name: string,
    response: RegistrationResponse,
  ): Promise<PasskeySummary> {
    this.requireAccount(token);
    const challenge = this.take(this.registrations, hashToken(token));
    if (!challenge) throw new ValidationError("The Touch ID setup expired. Try again.");
    const passkey = await this.passkeys.verifyRegistration(response, challenge);
    if (!passkey) throw new ValidationError("Touch ID setup could not be verified. Try again.");
    const createdAt = this.clock.now().toISOString();
    this.store.addPasskey({ ...passkey, name, createdAt });
    return { id: passkey.id, name, createdAt, lastUsedAt: null };
  }

  removePasskey(token: string, id: string): void {
    this.requireAccount(token);
    if (!this.store.removePasskey(id)) throw new NotFoundError("No such passkey.");
  }

  private dummy: Promise<string> | null = null;

  private dummyHash(): Promise<string> {
    this.dummy ??= this.hasher.hash(newToken());
    return this.dummy;
  }

  private requireAccount(token: string): NonNullable<ReturnType<AccountStore["account"]>> {
    const account = this.store.account();
    if (!account || !this.isSignedIn(token)) throw new UnauthenticatedError("Sign in first.");
    return account;
  }

  private assertNotLocked(): void {
    const seconds = this.throttle.lockedFor();
    if (seconds > 0) throw new TooManyAttemptsError(seconds);
  }

  private finishSignIn(ok: boolean): string {
    if (!ok) {
      this.throttle.recordFailure();
      throw new UnauthenticatedError("That didn't match. Check your username and password.");
    }
    this.throttle.recordSuccess();
    return this.startSession();
  }

  private startSession(): string {
    const token = newToken();
    const now = this.clock.now();
    this.store.createSession(hashToken(token), now, new Date(now.getTime() + SESSION_MS));
    return token;
  }

  private pending(challenge: string): PendingChallenge {
    return { challenge, expiresAt: this.clock.now().getTime() + CHALLENGE_MS };
  }

  /** One use only: a challenge is removed when read, and ignored after it expires. */
  private take(map: Map<string, PendingChallenge>, key: string): string | null {
    const entry = map.get(key);
    map.delete(key);
    return entry && entry.expiresAt > this.clock.now().getTime() ? entry.challenge : null;
  }
}
