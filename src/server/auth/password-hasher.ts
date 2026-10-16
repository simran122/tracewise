import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, stored: string): Promise<boolean>;
}

interface ScryptCost {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

const KEY_LENGTH = 64;
const SALT_BYTES = 16;

/** OWASP-recommended scrypt cost (N=2^17, r=8, p=1); tests pass a cheaper cost. */
const DEFAULT_COST: ScryptCost = { N: 2 ** 17, r: 8, p: 1 };

const scrypt = (password: string, salt: Buffer, cost: ScryptCost): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, { ...cost, maxmem: 256 * cost.N * cost.r }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });

/**
 * Salted scrypt (stdlib). Stored as `scrypt$N$r$p$salt$hash` so the cost can be raised later
 * without breaking existing passwords.
 */
export class ScryptPasswordHasher implements PasswordHasher {
  constructor(private readonly cost: ScryptCost = DEFAULT_COST) {}

  async hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_BYTES);
    const key = await scrypt(password, salt, this.cost);
    const { N, r, p } = this.cost;
    return ["scrypt", N, r, p, salt.toString("base64url"), key.toString("base64url")].join("$");
  }

  async verify(password: string, stored: string): Promise<boolean> {
    const [scheme, N, r, p, salt, expected] = stored.split("$");
    if (scheme !== "scrypt" || !N || !r || !p || !salt || !expected) return false;
    const key = await scrypt(password, Buffer.from(salt, "base64url"), {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    const want = Buffer.from(expected, "base64url");
    return key.length === want.length && timingSafeEqual(key, want);
  }
}
