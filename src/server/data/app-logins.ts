import type { Clock } from "../core/system.js";

/** A token from a server-side login. In memory only: never persisted, logged or returned to an agent. */
export interface LoginToken {
  readonly token: string;
  /** Seconds it may be reused; null: until the app answers 401. */
  readonly lifetimeSeconds: number | null;
}

interface HeldToken {
  readonly token: string;
  /** Epoch ms after which it's not reused. */
  readonly expiresAt: number | null;
}

/**
 * The app login tokens of running runs, one per run and credential (PLAN §9.5). A login happens only when there's
 * no token, it expired, or the app refused it; callers that need one at the same time share a single login, so a
 * credential never logs in twice at once. Cleared when the run ends.
 */
export class AppLoginSessions {
  private readonly sessions = new Map<string, Promise<HeldToken>>();

  constructor(private readonly clock: Clock) {}

  /**
   * The run's token for `credentialKey`, logging in with `logIn` when needed. `stale` is a token the app just
   * refused (HTTP 401): it's not handed out again. A failed login isn't kept: the next call tries again.
   */
  async token(
    runId: string,
    credentialKey: string,
    logIn: () => Promise<LoginToken>,
    stale?: string,
  ): Promise<string> {
    const key = `${runId}\n${credentialKey}`;
    const current = this.sessions.get(key);
    if (current) {
      const held = await current;
      if (held.token !== stale && (held.expiresAt === null || held.expiresAt > this.clock.now().getTime()))
        return held.token;
      // Another call already logged in again while this one waited: use that login.
      const replaced = this.sessions.get(key);
      if (replaced && replaced !== current) return (await replaced).token;
    }
    const fresh = logIn().then(({ token, lifetimeSeconds }) => ({
      token,
      expiresAt: lifetimeSeconds === null ? null : this.clock.now().getTime() + lifetimeSeconds * 1000,
    }));
    this.sessions.set(key, fresh);
    fresh.catch(() => {
      if (this.sessions.get(key) === fresh) this.sessions.delete(key);
    });
    return (await fresh).token;
  }

  /** Called when a run ends: its tokens are dropped. */
  releaseRun(runId: string): void {
    for (const key of [...this.sessions.keys()]) if (key.startsWith(`${runId}\n`)) this.sessions.delete(key);
  }
}
