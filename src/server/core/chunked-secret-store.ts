import { createHash } from "node:crypto";
import type { SecretStore } from "./keychain.js";

/**
 * Stored at the account itself when a value is split: `tracewise-chunks:v1:<count>:<sha256 of the value>`. The
 * manifest is written last and read first, so it is the commit point of a write.
 */
const MANIFEST = /^tracewise-chunks:v1:(\d{1,4}):([0-9a-f]{64})$/;
const MANIFEST_PREFIX = "tracewise-chunks:";

interface Manifest {
  readonly count: number;
  readonly sha256: string;
}

export interface ChunkLimits {
  /** Values up to this many UTF-8 bytes are stored as they are (existing secrets keep reading unchanged). */
  readonly plainBytes: number;
  /** Characters per stored chunk of the base64 form (ASCII, so no quoting grows it). */
  readonly chunkChars: number;
}

/**
 * Fits `security -i`'s ~4 KB line (`SECURITY_LINE_LIMIT`): worst-case quoting doubles a plain value, and base64
 * chunks never need quoting.
 */
export const SECURITY_CHUNK_LIMITS: ChunkLimits = { plainBytes: 1500, chunkChars: 3000 };

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

const parseManifest = (stored: string | null): Manifest | null => {
  const match = stored === null ? null : MANIFEST.exec(stored);
  return match?.[1] && match[2] ? { count: Number(match[1]), sha256: match[2] } : null;
};

/**
 * Decorator over a `SecretStore` whose single value is size-limited (the macOS Keychain through `security -i`).
 * A big value (an OAuth token set is ~9 KB) is written as base64 chunks under its own generation (keyed by its
 * hash), then the manifest; the old generation is deleted after. A reader sees the old value or the new one, and a
 * half-written, half-deleted or tampered value (hash mismatch, missing chunk) reads as `null`, never as a valid secret.
 */
export class ChunkedSecretStore implements SecretStore {
  constructor(
    private readonly inner: SecretStore,
    private readonly limits: ChunkLimits = SECURITY_CHUNK_LIMITS,
  ) {}

  async set(account: string, value: string): Promise<void> {
    const previous = parseManifest(await this.inner.get(account));
    // A value that looks like a manifest is always chunked, so a plain value can never be misread as one.
    if (Buffer.byteLength(value) <= this.limits.plainBytes && !value.startsWith(MANIFEST_PREFIX)) {
      await this.inner.set(account, value);
    } else {
      const encoded = Buffer.from(value, "utf8").toString("base64");
      const digest = sha256(value);
      const count = Math.ceil(encoded.length / this.limits.chunkChars);
      for (let index = 0; index < count; index++) {
        const start = index * this.limits.chunkChars;
        await this.inner.set(
          chunkAccount(account, digest, index),
          encoded.slice(start, start + this.limits.chunkChars),
        );
      }
      await this.inner.set(account, `${MANIFEST_PREFIX}v1:${String(count)}:${digest}`);
      if (previous?.sha256 === digest) return; // same value: its chunks are the ones just written
    }
    if (previous) await this.deleteChunks(account, previous);
  }

  async get(account: string): Promise<string | null> {
    const stored = await this.inner.get(account);
    const manifest = parseManifest(stored);
    if (!manifest) return stored;
    const chunks = await Promise.all(
      Array.from({ length: manifest.count }, (_, index) =>
        this.inner.get(chunkAccount(account, manifest.sha256, index)),
      ),
    );
    if (chunks.some((chunk) => chunk === null)) return null;
    const value = Buffer.from(chunks.join(""), "base64").toString("utf8");
    return sha256(value) === manifest.sha256 ? value : null;
  }

  async delete(account: string): Promise<void> {
    const manifest = parseManifest(await this.inner.get(account));
    await this.inner.delete(account);
    if (manifest) await this.deleteChunks(account, manifest);
  }

  private async deleteChunks(account: string, manifest: Manifest): Promise<void> {
    for (let index = 0; index < manifest.count; index++) {
      await this.inner.delete(chunkAccount(account, manifest.sha256, index));
    }
  }
}

const chunkAccount = (account: string, digest: string, index: number): string =>
  `${account}#chunk/${digest.slice(0, 16)}/${String(index)}`;
