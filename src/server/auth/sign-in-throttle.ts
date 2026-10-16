import type { Clock } from "../core/system.js";

const FREE_ATTEMPTS = 5;
const FIRST_LOCK_MS = 60_000;
const MAX_LOCK_MS = 15 * 60_000;

/**
 * Slows down password and passkey guessing: after 5 failures, sign-in locks for 1 minute, doubling up to 15 minutes.
 * One local account, so one counter. A success resets it.
 */
export class SignInThrottle {
  private failures = 0;
  private lockedUntil = 0;

  constructor(private readonly clock: Clock) {}

  /** Seconds left in the current lock, or 0 when sign-in is allowed. */
  lockedFor(): number {
    return Math.max(0, Math.ceil((this.lockedUntil - this.clock.now().getTime()) / 1000));
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures < FREE_ATTEMPTS) return;
    const lock = Math.min(FIRST_LOCK_MS * 2 ** (this.failures - FREE_ATTEMPTS), MAX_LOCK_MS);
    this.lockedUntil = this.clock.now().getTime() + lock;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.lockedUntil = 0;
  }
}
