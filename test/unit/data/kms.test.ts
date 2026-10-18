import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { KmsService, decryptAes256Gcm } from "../../../src/server/data/kms.js";
import { DataSourceStore } from "../../../src/server/persistence/data-source-store.js";
import { Database } from "../../../src/server/persistence/database.js";
import { FixedClock } from "../../support/fakes.js";

const masterKeyHex = crypto.randomBytes(32).toString("hex");
const masterKey = Buffer.from(masterKeyHex, "hex");

const encrypt = (plaintext: string, aad?: string): Buffer => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, encrypted, tag]);
};

describe("decryptAes256Gcm", () => {
  it("decrypts a ciphertext without AAD", () => {
    const ciphertext = encrypt("my-secret-token");
    expect(decryptAes256Gcm(masterKey, ciphertext)).toBe("my-secret-token");
  });

  it("decrypts a ciphertext with AAD", () => {
    const aad = "integration123|google_ads|refreshToken";
    const ciphertext = encrypt("refresh-token-value", aad);
    expect(decryptAes256Gcm(masterKey, ciphertext, aad)).toBe("refresh-token-value");
  });

  it("fails with wrong AAD", () => {
    const ciphertext = encrypt("secret", "correct-aad");
    expect(() => decryptAes256Gcm(masterKey, ciphertext, "wrong-aad")).toThrow();
  });

  it("fails with wrong key", () => {
    const ciphertext = encrypt("secret");
    const wrongKey = crypto.randomBytes(32);
    expect(() => decryptAes256Gcm(wrongKey, ciphertext)).toThrow();
  });

  it("fails with truncated ciphertext", () => {
    expect(() => decryptAes256Gcm(masterKey, Buffer.alloc(20))).toThrow("too short");
  });
});

describe("KmsService", () => {
  const setup = () => {
    const secrets = new MemorySecretStore();
    const store = new DataSourceStore(new Database(":memory:"));
    const clock = new FixedClock();
    const kms = new KmsService(secrets, store, clock);
    return { kms, secrets };
  };

  it("saves and retrieves a key", async () => {
    const { kms } = setup();
    await kms.saveKey("proj", "staging", masterKeyHex);
    const got = await kms.getKey("proj", "staging");
    expect(got).toBe(masterKeyHex);
    expect(kms.status("proj", "staging").saved).toBe(true);
  });

  it("clears a key", async () => {
    const { kms } = setup();
    await kms.saveKey("proj", "staging", masterKeyHex);
    await kms.clearKey("proj", "staging");
    expect(await kms.getKey("proj", "staging")).toBeNull();
    expect(kms.status("proj", "staging").saved).toBe(false);
  });

  it("rejects an invalid hex key", async () => {
    const { kms } = setup();
    await expect(kms.saveKey("proj", "staging", "not-hex")).rejects.toThrow();
  });

  it("rejects a key with wrong length", async () => {
    const { kms } = setup();
    await expect(kms.saveKey("proj", "staging", "aabb")).rejects.toThrow("64 hex");
  });
});
