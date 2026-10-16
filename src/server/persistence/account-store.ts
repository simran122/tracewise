import { z } from "zod";
import type { PasskeySummary } from "../../shared/schemas/auth.js";
import type { Database } from "./database.js";

export interface Account {
  readonly username: string;
  readonly passwordHash: string;
  /** Opaque WebAuthn user handle (base64url); never the username. */
  readonly webauthnUserId: string;
}

export type PasskeyTransport = "ble" | "cable" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb";

export interface StoredPasskey {
  readonly id: string;
  readonly name: string;
  readonly publicKey: Uint8Array;
  readonly counter: number;
  readonly transports: readonly PasskeyTransport[];
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

const accountRow = z.object({
  username: z.string(),
  password_hash: z.string(),
  webauthn_user_id: z.string(),
});

const passkeyRow = z.object({
  id: z.string(),
  name: z.string(),
  public_key: z.string(),
  counter: z.number(),
  transports_json: z.string(),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
});

const transportsSchema = z.array(z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]));

const toPasskey = (row: z.infer<typeof passkeyRow>): StoredPasskey => ({
  id: row.id,
  name: row.name,
  publicKey: Buffer.from(row.public_key, "base64url"),
  counter: row.counter,
  transports: transportsSchema.parse(JSON.parse(row.transports_json)),
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
});

/** The single local account, its passkeys, and sign-in sessions (stored as SHA-256 hashes, never raw). */
export class AccountStore {
  constructor(private readonly db: Database) {}

  account(): Account | null {
    const row = this.db.get(
      "SELECT username, password_hash, webauthn_user_id FROM account WHERE id = 1",
      accountRow,
    );
    return row
      ? { username: row.username, passwordHash: row.password_hash, webauthnUserId: row.webauthn_user_id }
      : null;
  }

  createAccount(account: Account, now: Date): void {
    this.db.run(
      `INSERT INTO account (id, username, password_hash, webauthn_user_id, created_at, updated_at)
       VALUES (1, :username, :hash, :userId, :now, :now)`,
      {
        username: account.username,
        hash: account.passwordHash,
        userId: account.webauthnUserId,
        now: now.toISOString(),
      },
    );
  }

  setPasswordHash(hash: string, now: Date): void {
    this.db.run("UPDATE account SET password_hash = :hash, updated_at = :now WHERE id = 1", {
      hash,
      now: now.toISOString(),
    });
  }

  /** Forgot the password: removes the account, its passkeys and sessions; the next visit shows setup again. */
  reset(): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM sessions");
      this.db.run("DELETE FROM passkeys");
      this.db.run("DELETE FROM account");
    });
  }

  // ------------------------------------------------------------ passkeys

  passkeys(): StoredPasskey[] {
    return this.db.all("SELECT * FROM passkeys ORDER BY created_at", passkeyRow).map(toPasskey);
  }

  passkey(id: string): StoredPasskey | null {
    const row = this.db.get("SELECT * FROM passkeys WHERE id = :id", passkeyRow, { id });
    return row ? toPasskey(row) : null;
  }

  addPasskey(passkey: Omit<StoredPasskey, "lastUsedAt">): void {
    this.db.run(
      `INSERT INTO passkeys (id, name, public_key, counter, transports_json, created_at)
       VALUES (:id, :name, :key, :counter, :transports, :created)`,
      {
        id: passkey.id,
        name: passkey.name,
        key: Buffer.from(passkey.publicKey).toString("base64url"),
        counter: passkey.counter,
        transports: JSON.stringify(passkey.transports),
        created: passkey.createdAt,
      },
    );
  }

  recordPasskeyUse(id: string, counter: number, now: Date): void {
    this.db.run("UPDATE passkeys SET counter = :counter, last_used_at = :now WHERE id = :id", {
      id,
      counter,
      now: now.toISOString(),
    });
  }

  removePasskey(id: string): boolean {
    const exists = this.passkey(id) !== null;
    this.db.run("DELETE FROM passkeys WHERE id = :id", { id });
    return exists;
  }

  passkeySummaries(): PasskeySummary[] {
    return this.passkeys().map(({ id, name, createdAt, lastUsedAt }) => ({
      id,
      name,
      createdAt,
      lastUsedAt,
    }));
  }

  // ------------------------------------------------------------ sessions

  createSession(tokenHash: string, now: Date, expiresAt: Date): void {
    this.db.run("DELETE FROM sessions WHERE expires_at <= :now", { now: now.toISOString() });
    this.db.run("INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (:hash, :now, :expires)", {
      hash: tokenHash,
      now: now.toISOString(),
      expires: expiresAt.toISOString(),
    });
  }

  hasSession(tokenHash: string, now: Date): boolean {
    return (
      this.db.get(
        "SELECT 1 AS ok FROM sessions WHERE token_hash = :hash AND expires_at > :now",
        z.object({ ok: z.number() }),
        { hash: tokenHash, now: now.toISOString() },
      ) !== null
    );
  }

  deleteSession(tokenHash: string): void {
    this.db.run("DELETE FROM sessions WHERE token_hash = :hash", { hash: tokenHash });
  }

  deleteAllSessions(): void {
    this.db.run("DELETE FROM sessions");
  }
}
