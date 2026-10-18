import crypto from "node:crypto";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { KmsService, decryptAes256Gcm, kmsFetchTool } from "../../../src/server/data/kms.js";
import type { DataToolContext } from "../../../src/server/data/data-tools.js";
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

describe("kmsFetchTool", () => {
  const mockServer = setupServer();
  beforeAll(() => {
    mockServer.listen({ onUnhandledRequest: "error" });
  });
  afterEach(() => {
    mockServer.resetHandlers();
  });
  afterAll(() => {
    mockServer.close();
  });

  const setupFetch = async () => {
    const secrets = new MemorySecretStore();
    const store = new DataSourceStore(new Database(":memory:"));
    const clock = new FixedClock();
    const kms = new KmsService(secrets, store, clock);
    await kms.saveKey("proj", "dev", masterKeyHex);
    const tool = kmsFetchTool(kms);
    const context: DataToolContext = {
      runId: "run-1",
      projectId: "proj",
      environment: "dev",
      sources: [],
      secretsFor: () => Promise.resolve({}),
    };
    return { tool, context };
  };

  it("decrypts and fetches with bearer header", async () => {
    const token = "my-secret-access-token";
    const cipherB64 = encrypt(token).toString("base64");

    mockServer.use(
      http.get("https://api.example.com/v1/metrics", ({ request }) => {
        const auth = request.headers.get("Authorization");
        if (auth !== `Bearer ${token}`) return HttpResponse.json({ error: "unauthorized" }, { status: 401 });
        return HttpResponse.json({ impressions: 1000, clicks: 50 });
      }),
    );

    const { tool, context } = await setupFetch();
    const result = await tool.run(
      {
        ciphertext: cipherB64,
        url: "https://api.example.com/v1/metrics",
        auth_in: "header",
        auth_name: "Authorization",
        auth_prefix: "Bearer",
      },
      context,
    );
    expect(JSON.parse(result)).toEqual({ impressions: 1000, clicks: 50 });
  });

  it("decrypts and fetches with query param", async () => {
    const token = "fb-access-token";
    const cipherB64 = encrypt(token).toString("base64");

    mockServer.use(
      http.get("https://graph.facebook.com/v21.0/act_123/insights", ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("access_token") !== token)
          return HttpResponse.json({ error: "bad token" }, { status: 401 });
        return HttpResponse.json({ data: [{ impressions: "500" }] });
      }),
    );

    const { tool, context } = await setupFetch();
    const result = await tool.run(
      {
        ciphertext: cipherB64,
        url: "https://graph.facebook.com/v21.0/act_123/insights",
        auth_in: "query",
        auth_name: "access_token",
        query: { fields: "impressions" },
      },
      context,
    );
    expect(JSON.parse(result)).toEqual({ data: [{ impressions: "500" }] });
  });

  it("scrubs the token from the response body", async () => {
    const token = "secret-token-value";
    const cipherB64 = encrypt(token).toString("base64");

    mockServer.use(
      http.get("https://api.example.com/echo", () =>
        HttpResponse.json({ token: token, message: "ok" }),
      ),
    );

    const { tool, context } = await setupFetch();
    const result = await tool.run(
      { ciphertext: cipherB64, url: "https://api.example.com/echo" },
      context,
    );
    expect(result).not.toContain(token);
    expect(result).toContain("[REDACTED]");
  });

  it("rejects HTTP URLs", async () => {
    const cipherB64 = encrypt("token").toString("base64");
    const { tool, context } = await setupFetch();
    await expect(
      tool.run({ ciphertext: cipherB64, url: "http://api.example.com/v1" }, context),
    ).rejects.toThrow("HTTPS");
  });

  it("throws on missing KMS key", async () => {
    const secrets = new MemorySecretStore();
    const store = new DataSourceStore(new Database(":memory:"));
    const kms = new KmsService(secrets, store, new FixedClock());
    const tool = kmsFetchTool(kms);
    const context: DataToolContext = {
      runId: "run-1",
      projectId: "proj",
      environment: "dev",
      sources: [],
      secretsFor: () => Promise.resolve({}),
    };
    await expect(
      tool.run({ ciphertext: "AAAA", url: "https://api.example.com/v1" }, context),
    ).rejects.toThrow("No KMS key");
  });
});
