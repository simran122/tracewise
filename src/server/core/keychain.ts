import { spawn } from "node:child_process";

/** Secret storage. The server process is the only reader; values never reach agents (PLAN §9.5). */
export interface SecretStore {
  set(account: string, value: string): Promise<void>;
  get(account: string): Promise<string | null>;
  delete(account: string): Promise<void>;
}

/** Multi-line secrets (private keys) are stored base64-encoded: `security` takes one line per value. */
export const encodeMultiline = (value: string): string => Buffer.from(value).toString("base64");
export const decodeMultiline = (stored: string): string => Buffer.from(stored, "base64").toString("utf8");

/** Quotes a value for the `security -i` command language. */
export const quoteForSecurity = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * `security -i` reads one command line of about 4 KB (measured: a 4029-character value is the most `set` accepts,
 * spike 2026-10-19); longer lines fail. `ChunkedSecretStore` splits bigger values to stay under this.
 */
export const SECURITY_LINE_LIMIT = 4000;

/**
 * macOS Keychain via `security -i`: commands are written to stdin, so secrets never appear in argv
 * (and therefore never in `ps`). One value must fit one command line: wrap it in `ChunkedSecretStore`.
 */
export class MacKeychain implements SecretStore {
  constructor(private readonly service: string) {}

  async set(account: string, value: string): Promise<void> {
    if (/[\r\n]/.test(value) || /[\r\n]/.test(account)) {
      throw new Error("Keychain values cannot contain line breaks; store multi-line secrets base64-encoded.");
    }
    const command = `add-generic-password -U -s ${quoteForSecurity(this.service)} -a ${quoteForSecurity(account)} -w ${quoteForSecurity(value)}`;
    // Said plainly instead of `security`'s silent failure on an over-long line.
    if (Buffer.byteLength(command) > SECURITY_LINE_LIMIT) {
      throw new Error("Keychain value is too long for one `security` command; store it through ChunkedSecretStore.");
    }
    await this.securityShell(command);
  }

  async get(account: string): Promise<string | null> {
    const output = await this.securityShell(
      `find-generic-password -s ${quoteForSecurity(this.service)} -a ${quoteForSecurity(account)} -w`,
    ).catch(() => null);
    return output === null ? null : output.replace(/\n$/, "");
  }

  async delete(account: string): Promise<void> {
    await this.securityShell(
      `delete-generic-password -s ${quoteForSecurity(this.service)} -a ${quoteForSecurity(account)}`,
    ).catch(() => undefined);
  }

  private securityShell(command: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0 && !/error|could not be found/i.test(stderr)) resolve(stdout);
        else reject(new Error("Keychain command failed"));
      });
      child.stdin.end(`${command}\n`);
    });
  }
}

/** In-memory store for tests. */
export class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>();

  set(account: string, value: string): Promise<void> {
    this.values.set(account, value);
    return Promise.resolve();
  }

  get(account: string): Promise<string | null> {
    return Promise.resolve(this.values.get(account) ?? null);
  }

  delete(account: string): Promise<void> {
    this.values.delete(account);
    return Promise.resolve();
  }
}
