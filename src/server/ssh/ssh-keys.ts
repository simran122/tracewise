import { open, readFile, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import type { ImportSshKeyRequest, SaveSshKeyRequest, SshKeyDto } from "../../shared/schemas/ssh-key.js";
import { uniqueSlug } from "../../shared/slug.js";
import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import { type SecretStore, decodeMultiline, encodeMultiline } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { Database } from "../persistence/database.js";
import { sshFingerprint } from "./fingerprint.js";

/** Keychain accounts for one saved key. Separate from data sources' `<project>/<env>/<source>/<field>`. */
const account = (id: string, field: "privateKey" | "passphrase"): string => `ssh-keys/${id}/${field}`;

const keyRow = z.object({
  id: z.string(),
  name: z.string(),
  key_type: z.string(),
  fingerprint: z.string(),
  is_default: z.number(),
  created_at: z.string(),
});
const usageRow = z.object({ project: z.string(), environment: z.string(), name: z.string() });

/** The secrets a connector gets for a saved key: what a server source would otherwise store itself. */
export interface SharedSshKeys {
  exists(id: string): boolean;
  secretsFor(id: string): Promise<Readonly<Record<string, string>> | null>;
}

/** ssh2's parse errors can quote key bytes: only these fixed sentences ever reach you. */
const KEY_PROBLEMS: readonly { readonly match: RegExp; readonly message: string }[] = [
  { match: /no passphrase given/i, message: "This key is protected: enter its passphrase." },
  {
    match: /bad passphrase|bad decrypt|integrity check|wrong passphrase/i,
    message: "The passphrase is wrong.",
  },
];
const UNREADABLE = "This isn't a private key SSH can read (OpenSSH or PEM format).";

const looksLikePrivateKey = (head: string): boolean => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(head);

/**
 * SSH keys saved once (Settings → SSH keys) and picked by each server source. The key is parsed when you save it, so a
 * wrong passphrase or an unreadable key is caught then, not during a run. The first key becomes the default.
 */
export class SshKeyService implements SharedSshKeys {
  constructor(
    private readonly db: Database,
    private readonly secrets: SecretStore,
    private readonly clock: Clock,
    /** Folder "Import from ~/.ssh" reads (config `sshDir`). */
    private readonly sshDir: string,
  ) {}

  list(): SshKeyDto[] {
    return this.db
      .all("SELECT * FROM ssh_keys ORDER BY is_default DESC, name", keyRow)
      .map((row) => this.toDto(row));
  }

  exists(id: string): boolean {
    return (
      this.db.get("SELECT id FROM ssh_keys WHERE id = :id", z.object({ id: z.string() }), { id }) !== null
    );
  }

  async save(request: SaveSshKeyRequest): Promise<SshKeyDto> {
    return this.saveKey(request, "privateKey");
  }

  /** `keyField`: where a key problem shows in the form (the pasted key, or the chosen file). */
  private async saveKey(request: SaveSshKeyRequest, keyField: "privateKey" | "file"): Promise<SshKeyDto> {
    const { ssh } = await this.parse(request.privateKey, request.passphrase, keyField);
    const taken = new Set(this.list().map((key) => key.id));
    const id = uniqueSlug(request.name, taken);
    if (!id) throw new ValidationError("Use at least one letter or digit in the name.", { field: "name" });
    await this.secrets.set(account(id, "privateKey"), encodeMultiline(request.privateKey));
    if (request.passphrase) await this.secrets.set(account(id, "passphrase"), request.passphrase);
    const isDefault = taken.size === 0;
    this.db.run(
      `INSERT INTO ssh_keys (id, name, key_type, fingerprint, is_default, created_at)
       VALUES (:id, :name, :type, :fingerprint, :isDefault, :now)`,
      {
        id,
        name: request.name,
        type: ssh.type,
        fingerprint: sshFingerprint(ssh.publicKey),
        isDefault: isDefault ? 1 : 0,
        now: this.clock.now().toISOString(),
      },
    );
    return this.require(id);
  }

  /** Reads the file from ~/.ssh on this Mac and saves it like a pasted key; the browser never sees it. */
  async importFile(request: ImportSshKeyRequest): Promise<SshKeyDto> {
    const dir = resolve(this.sshDir);
    const path = resolve(dir, request.file);
    if (!path.startsWith(dir + sep)) throw new ValidationError("A file name in ~/.ssh", { field: "file" });
    const privateKey = await readFile(path, "utf8").catch(() => {
      throw new ValidationError(`Couldn't read ~/.ssh/${request.file}.`, { field: "file" });
    });
    return this.saveKey(
      { name: request.name, privateKey, ...(request.passphrase ? { passphrase: request.passphrase } : {}) },
      "file",
    );
  }

  /** Private key files in ~/.ssh (checked by their first line), so you can pick instead of pasting. */
  async keyFiles(): Promise<string[]> {
    const names = await readdir(this.sshDir).catch(() => []);
    const candidates = names.filter((name) => /^[A-Za-z0-9._-]{1,128}$/.test(name) && !name.endsWith(".pub"));
    const checks = await Promise.all(
      candidates.map(async (name) => {
        const handle = await open(join(this.sshDir, name), "r").catch(() => null);
        if (!handle) return null;
        try {
          const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0);
          return looksLikePrivateKey(buffer.subarray(0, bytesRead).toString("utf8")) ? name : null;
        } catch {
          return null; // a folder or unreadable file
        } finally {
          await handle.close();
        }
      }),
    );
    return checks.filter((name) => name !== null).sort();
  }

  setDefault(id: string): SshKeyDto {
    this.require(id);
    this.db.transaction(() => {
      this.db.run("UPDATE ssh_keys SET is_default = (id = :id)", { id });
    });
    return this.require(id);
  }

  /** Refused while servers use it, so a server never silently loses its key. */
  async remove(id: string): Promise<void> {
    const key = this.require(id);
    if (key.usedBy.length > 0) {
      throw new ConflictError(
        `"${key.name}" is used by ${key.usedBy.join(", ")}. Pick another key for them first.`,
      );
    }
    await this.secrets.delete(account(id, "privateKey"));
    await this.secrets.delete(account(id, "passphrase"));
    this.db.transaction(() => {
      this.db.run("DELETE FROM ssh_keys WHERE id = :id", { id });
      // Keep one default while keys remain.
      this.db.run(
        `UPDATE ssh_keys SET is_default = 1 WHERE id = (SELECT id FROM ssh_keys ORDER BY created_at LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM ssh_keys WHERE is_default = 1)`,
      );
    });
  }

  /** Server-side only, for connectors. */
  async secretsFor(id: string): Promise<Readonly<Record<string, string>> | null> {
    const stored = await this.secrets.get(account(id, "privateKey"));
    if (stored === null) return null;
    const passphrase = await this.secrets.get(account(id, "passphrase"));
    return { privateKey: decodeMultiline(stored), ...(passphrase ? { passphrase } : {}) };
  }

  private async parse(
    privateKey: string,
    passphrase: string | undefined,
    keyField: "privateKey" | "file",
  ): Promise<{ readonly ssh: { readonly type: string; readonly publicKey: Buffer } }> {
    // Loaded on first use, like the SSH connector.
    // `utils` is only on ssh2's CommonJS default export under Node's ESM loader.
    const { utils } = (await import("ssh2")).default;
    const parsed = utils.parseKey(privateKey, passphrase);
    if (parsed instanceof Error) {
      const problem = KEY_PROBLEMS.find((p) => p.match.test(parsed.message));
      throw problem
        ? new ValidationError(problem.message, { field: "passphrase" })
        : new ValidationError(UNREADABLE, { field: keyField });
    }
    if (!parsed.isPrivateKey()) {
      throw new ValidationError("That's a public key: use the private key.", { field: keyField });
    }
    return { ssh: { type: parsed.type, publicKey: parsed.getPublicSSH() } };
  }

  private require(id: string): SshKeyDto {
    const row = this.db.get("SELECT * FROM ssh_keys WHERE id = :id", keyRow, { id });
    if (!row) throw new NotFoundError(`No SSH key ${id}.`);
    return this.toDto(row);
  }

  private toDto(row: z.infer<typeof keyRow>): SshKeyDto {
    const usedBy = this.db
      .all(
        `SELECT coalesce(p.name, d.project_id) AS project, d.environment, d.name
         FROM data_sources d LEFT JOIN projects p ON p.id = d.project_id
         WHERE d.kind = 'server' AND json_extract(d.settings_json, '$.sshKeyId') = :id
         ORDER BY project, d.environment, d.name`,
        usageRow,
        { id: row.id },
      )
      .map((use) => `${use.project} · ${use.environment} · ${use.name}`);
    return {
      id: row.id,
      name: row.name,
      keyType: row.key_type,
      fingerprint: row.fingerprint,
      isDefault: row.is_default === 1,
      usedBy,
      createdAt: row.created_at,
    };
  }
}
