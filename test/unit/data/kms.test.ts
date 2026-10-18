import crypto from "node:crypto";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import type { DataTool, DataToolContext } from "../../../src/server/data/data-tools.js";
import {
  KmsService,
  decryptAes256Gcm,
  kmsAllowHostTool,
  kmsFetchTool,
  kmsVerifyTool,
} from "../../../src/server/data/kms.js";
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
  return Buffer.concat([iv, encrypted, cipher.getAuthTag()]);
};

const newKms = (): KmsService => {
  const db = new Database(":memory:");
  return new KmsService(new MemorySecretStore(), new DataSourceStore(db), db, new FixedClock());
};

const context: DataToolContext = {
  runId: "run-1",
  projectId: "proj",
  environment: "dev",
  sources: [],
  secretsFor: () => Promise.resolve({}),
};

/** As DataToolService calls a tool: input parsed (defaults applied) first. */
const call = (tool: DataTool, args: unknown): Promise<string> => tool.run(tool.input.parse(args), context);

describe("decryptAes256Gcm", () => {
  it("decrypts a ciphertext without AAD", () => {
    expect(decryptAes256Gcm(masterKey, encrypt("my-secret-token"))).toBe("my-secret-token");
  });

  it("decrypts a ciphertext with AAD", () => {
    const aad = "integration123|google_ads|refreshToken";
    expect(decryptAes256Gcm(masterKey, encrypt("refresh-token-value", aad), aad)).toBe("refresh-token-value");
  });

  it("fails with wrong AAD", () => {
    expect(() => decryptAes256Gcm(masterKey, encrypt("secret", "correct-aad"), "wrong-aad")).toThrow();
  });

  it("fails with wrong key", () => {
    expect(() => decryptAes256Gcm(crypto.randomBytes(32), encrypt("secret"))).toThrow();
  });

  it("fails with truncated ciphertext", () => {
    expect(() => decryptAes256Gcm(masterKey, Buffer.alloc(20))).toThrow("too short");
  });
});

describe("KmsService", () => {
  it("saves and retrieves a key", async () => {
    const kms = newKms();
    await kms.saveKey("proj", "staging", masterKeyHex);
    expect(await kms.getKey("proj", "staging")).toBe(masterKeyHex);
    expect(kms.status("proj", "staging").saved).toBe(true);
  });

  it("clears a key", async () => {
    const kms = newKms();
    await kms.saveKey("proj", "staging", masterKeyHex);
    await kms.clearKey("proj", "staging");
    expect(await kms.getKey("proj", "staging")).toBeNull();
    expect(kms.status("proj", "staging").saved).toBe(false);
  });

  it("rejects an invalid hex key", async () => {
    await expect(newKms().saveKey("proj", "staging", "not-hex")).rejects.toThrow();
  });

  it("rejects a key with wrong length", async () => {
    await expect(newKms().saveKey("proj", "staging", "aabb")).rejects.toThrow("64 hex");
  });

  it("explains a failed decryption", async () => {
    const kms = newKms();
    await kms.saveKey("proj", "dev", masterKeyHex);
    const ciphertext = encrypt("x", "right").toString("base64");
    await expect(
      kms.decrypt("proj", "dev", { ciphertext, algorithm: "aes-256-gcm", aad: "wrong" }),
    ).rejects.toThrow("wrong AAD");
  });

  it("keeps approved hosts per project", () => {
    const kms = newKms();
    kms.allowHost("proj", "graph.facebook.com");
    kms.allowHost("proj", "graph.facebook.com");
    expect(kms.allowedHosts("proj")).toEqual(["graph.facebook.com"]);
    expect(kms.allowedHosts("other")).toEqual([]);
  });
});

describe("kms_verify", () => {
  it("reports length and shape, never the value", async () => {
    const kms = newKms();
    await kms.saveKey("proj", "dev", masterKeyHex);
    const token = "EAAB-very-secret-token";
    const result = await call(kmsVerifyTool(kms), { ciphertext: encrypt(token, "a|b").toString("base64"), aad: "a|b" });
    expect(JSON.parse(result)).toEqual({ decrypted: true, length: token.length, shape: "opaque" });
    expect(result).not.toContain(token);
  });
});

describe("kms_allow_host", () => {
  it("accepts a bare host only", () => {
    const tool = kmsAllowHostTool(newKms());
    expect(tool.input.safeParse({ host: "graph.facebook.com", reason: "Meta insights" }).success).toBe(true);
    expect(tool.input.safeParse({ host: "https://evil.com/x", reason: "Meta insights" }).success).toBe(false);
  });

  it("asks the user, then saves the host", async () => {
    const kms = newKms();
    const tool = kmsAllowHostTool(kms);
    const args = tool.input.parse({ host: "Graph.Facebook.com", reason: "Meta insights for Lovish" });
    expect(tool.confirm?.(args)).toContain("graph.facebook.com");
    await tool.run(args, context);
    expect(kms.allowedHosts("proj")).toEqual(["graph.facebook.com"]);
  });

  it("is settled once the host is approved, so a second agent doesn't re-prompt", () => {
    const kms = newKms();
    const tool = kmsAllowHostTool(kms);
    const args = tool.input.parse({ host: "graph.facebook.com", reason: "Meta insights" });
    expect(tool.settled?.(args, { projectId: "proj" })).toBe(false);
    kms.allowHost("proj", "graph.facebook.com");
    expect(tool.settled?.(args, { projectId: "proj" })).toBe(true);
    // Per project: another project still has to approve it.
    expect(tool.settled?.(args, { projectId: "other" })).toBe(false);
  });
});

describe("kms_fetch", () => {
  const server = setupServer();
  beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
  });
  afterEach(() => {
    server.resetHandlers();
  });
  afterAll(() => {
    server.close();
  });

  const token = "tok/en+with=chars";
  const ciphertext = encrypt(token).toString("base64");

  const approved = async (host: string): Promise<DataTool> => {
    const kms = newKms();
    await kms.saveKey("proj", "dev", masterKeyHex);
    kms.allowHost("proj", host);
    return kmsFetchTool(kms);
  };

  it("refuses a host the user hasn't approved, before decrypting or sending", async () => {
    const tool = await approved("graph.facebook.com");
    await expect(call(tool, { ciphertext, url: "https://evil.example.com/steal" })).rejects.toThrow(
      "kms_allow_host",
    );
  });

  it("sends the token as a bearer header by default", async () => {
    server.use(
      http.get("https://api.example.com/v1/metrics", ({ request }) =>
        request.headers.get("authorization") === `Bearer ${token}`
          ? HttpResponse.json({ impressions: 1000 })
          : HttpResponse.json({ error: "unauthorized" }, { status: 401 }),
      ),
    );
    const result = await call(await approved("api.example.com"), {
      ciphertext,
      url: "https://api.example.com/v1/metrics",
    });
    expect(JSON.parse(result)).toEqual({ status: 200, body: { impressions: 1000 } });
  });

  it("sends the token as a query parameter (Meta) and merges the URL's own query", async () => {
    server.use(
      http.get("https://graph.facebook.com/v21.0/act_123/insights", ({ request }) => {
        const params = new URL(request.url).searchParams;
        return params.get("access_token") === token && params.get("level") === "campaign"
          ? HttpResponse.json({ data: [{ impressions: "500" }], fields: params.get("fields") })
          : HttpResponse.json({ error: "bad request" }, { status: 400 });
      }),
    );
    const result = await call(await approved("graph.facebook.com"), {
      ciphertext,
      url: "https://graph.facebook.com/v21.0/act_123/insights?level=campaign",
      key_as: { in: "query", name: "access_token" },
      query: { fields: "impressions" },
    });
    expect(JSON.parse(result)).toEqual({ status: 200, body: { data: [{ impressions: "500" }], fields: "impressions" } });
  });

  it("scrubs the token from answers and errors, raw and URL-encoded", async () => {
    server.use(
      http.get("https://api.example.com/echo", () => HttpResponse.json({ raw: token, encoded: encodeURIComponent(token) })),
      http.get("https://api.example.com/fail", () => HttpResponse.text(`invalid token ${token}`, { status: 401 })),
    );
    const tool = await approved("api.example.com");
    const ok = await call(tool, { ciphertext, url: "https://api.example.com/echo" });
    expect(ok).not.toContain(token);
    expect(ok).not.toContain(encodeURIComponent(token));
    const failure = await call(tool, { ciphertext, url: "https://api.example.com/fail" }).catch(
      (error: unknown) => String(error),
    );
    expect(failure).toContain("401");
    expect(failure).not.toContain(token);
  });

  it("refuses a GET that some APIs turn into a write", async () => {
    const tool = await approved("graph.facebook.com");
    await expect(
      call(tool, { ciphertext, url: "https://graph.facebook.com/v21.0/123", query: { method: "DELETE" } }),
    ).rejects.toThrow("not allowed");
  });

  it("takes https URLs only", () => {
    const tool = kmsFetchTool(newKms());
    expect(tool.input.safeParse({ ciphertext, url: "http://api.example.com/v1" }).success).toBe(false);
  });

  it("says when the environment has no KMS key", async () => {
    const kms = newKms();
    kms.allowHost("proj", "api.example.com");
    await expect(call(kmsFetchTool(kms), { ciphertext, url: "https://api.example.com/v1" })).rejects.toThrow(
      "No KMS key",
    );
  });
});
