import crypto from "node:crypto";
import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import {
  KMS_ALGORITHMS,
  KMS_KEY_LENGTHS,
  type KmsAlgorithm,
  type KmsKeyStatus,
  kmsDecryptInputSchema,
} from "../../shared/schemas/kms.js";
import type { SecretStore } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { DataSourceStore } from "../persistence/data-source-store.js";
import type { DataTool } from "./data-tools.js";

const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;

const kmsAccount = (projectId: string, environment: string): string =>
  `${projectId}/${environment}/kms/masterKey`;

export function decryptAes256Gcm(
  masterKey: Buffer,
  ciphertext: Buffer,
  aad?: string,
): string {
  if (ciphertext.length < GCM_IV_LENGTH + GCM_TAG_LENGTH + 1) {
    throw new Error("Ciphertext too short for AES-256-GCM (need iv + tag + at least 1 byte).");
  }
  const iv = ciphertext.subarray(0, GCM_IV_LENGTH);
  const tag = ciphertext.subarray(ciphertext.length - GCM_TAG_LENGTH);
  const data = ciphertext.subarray(GCM_IV_LENGTH, ciphertext.length - GCM_TAG_LENGTH);
  const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return decipher.update(data, undefined, "utf8") + decipher.final("utf8");
}

function parseKey(hex: string, algorithm: KmsAlgorithm): Buffer {
  const expected = KMS_KEY_LENGTHS[algorithm];
  const key = Buffer.from(hex, "hex");
  if (key.length !== expected) {
    throw new Error(
      `KMS key must be ${expected * 2} hex characters (${expected} bytes) for ${algorithm}; got ${hex.length} characters.`,
    );
  }
  return key;
}

export class KmsService {
  constructor(
    private readonly secrets: SecretStore,
    private readonly store: DataSourceStore,
    private readonly clock: Clock,
  ) {}

  async saveKey(projectId: string, environment: EnvironmentKind, value: string): Promise<void> {
    parseKey(value.trim(), "aes-256-gcm");
    const account = kmsAccount(projectId, environment);
    await this.secrets.set(account, value.trim());
    this.store.markCredentialSaved(account, this.clock.now());
  }

  async clearKey(projectId: string, environment: EnvironmentKind): Promise<void> {
    const account = kmsAccount(projectId, environment);
    await this.secrets.delete(account);
    this.store.clearCredential(account);
  }

  status(projectId: string, environment: EnvironmentKind): KmsKeyStatus {
    const account = kmsAccount(projectId, environment);
    const updatedAt = this.store.credentialSavedAt(account);
    return { saved: updatedAt !== null, updatedAt };
  }

  async getKey(projectId: string, environment: EnvironmentKind): Promise<string | null> {
    return this.secrets.get(kmsAccount(projectId, environment));
  }
}

export const kmsDecryptTool = (kms: KmsService): DataTool => ({
  name: "kms_decrypt",
  description:
    "Decrypts a base64-encoded ciphertext using this environment's KMS master key (AES-256-GCM). " +
    "Read the project's code to learn the ciphertext format and AAD pattern, then pass them here. " +
    "Typical flow: mongo_find to read the ciphertext field, then kms_decrypt with the base64 value.",
  input: kmsDecryptInputSchema.extend({
    source: z.string().optional().describe("Ignored (KMS key is per environment, not per source)"),
  }),
  run: async (raw, context) => {
    const args = raw as z.infer<typeof kmsDecryptInputSchema>;
    const hex = await kms.getKey(context.projectId, context.environment);
    if (!hex) {
      throw new Error(
        `No KMS key saved for the ${context.environment} environment. Ask the user to add one in the project settings.`,
      );
    }
    const masterKey = parseKey(hex, args.algorithm);
    const ciphertext = Buffer.from(args.ciphertext, "base64");
    const plaintext = decryptAes256Gcm(masterKey, ciphertext, args.aad);
    return plaintext;
  },
});

const FETCH_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 5_000_000;

const querySchema = z
  .record(z.string().min(1).max(100), z.union([z.string().max(4000), z.number(), z.boolean()]))
  .optional()
  .describe("Additional query parameters");

export const kmsFetchTool = (kms: KmsService): DataTool => ({
  name: "kms_fetch",
  description:
    "Decrypts a credential with this environment's KMS key and GETs an HTTPS API with it — in one step. " +
    "The decrypted token stays server-side and never appears in your conversation. " +
    "Flow: mongo_find → read the ciphertext field → kms_fetch with ciphertext, the API URL, and auth placement. " +
    "Works with any API (Meta, Google Ads, DV360, etc.).",
  input: z.strictObject({
    ciphertext: z.string().min(1).describe("Base64-encoded ciphertext (iv || encrypted || authTag)"),
    algorithm: z.enum(KMS_ALGORITHMS).default("aes-256-gcm"),
    aad: z.string().max(1000).optional().describe("Additional authenticated data (AAD)"),
    url: z.string().min(1).max(2000).describe("Full HTTPS URL to GET, e.g. https://graph.facebook.com/v21.0/act_123/insights"),
    auth_in: z
      .enum(["header", "query"])
      .default("header")
      .describe("Where to place the token: 'header' or 'query'"),
    auth_name: z
      .string()
      .max(100)
      .default("Authorization")
      .describe("Header name or query param name, e.g. 'Authorization' or 'access_token'"),
    auth_prefix: z
      .string()
      .max(50)
      .default("Bearer")
      .describe("Prefix in the header value (e.g. 'Bearer'). Ignored when auth_in is 'query'."),
    query: querySchema,
  }),
  run: async (raw, context) => {
    const args = raw as {
      readonly ciphertext: string;
      readonly algorithm: KmsAlgorithm;
      readonly aad?: string;
      readonly url: string;
      readonly auth_in: "header" | "query";
      readonly auth_name: string;
      readonly auth_prefix: string;
      readonly query?: Readonly<Record<string, string | number | boolean>>;
    };

    const hex = await kms.getKey(context.projectId, context.environment);
    if (!hex) {
      throw new Error(
        `No KMS key saved for the ${context.environment} environment. Ask the user to add one in the project settings.`,
      );
    }
    const masterKey = parseKey(hex, args.algorithm);
    const token = decryptAes256Gcm(masterKey, Buffer.from(args.ciphertext, "base64"), args.aad);

    const url = new URL(args.url);
    if (url.protocol !== "https:") throw new Error("Only HTTPS URLs are allowed.");
    if (args.query) {
      for (const [k, v] of Object.entries(args.query)) url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = { accept: "application/json" };
    if (args.auth_in === "query") {
      url.searchParams.set(args.auth_name, token);
    } else {
      headers[args.auth_name] = args.auth_prefix ? `${args.auth_prefix} ${token}` : token;
    }

    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error(`The API redirected (HTTP ${response.status}); redirects aren't followed to protect the token.`);
    }
    if (Number(response.headers.get("content-length") ?? 0) > MAX_RESPONSE_BYTES) {
      await response.body?.cancel();
      throw new Error("Response over 5 MB: ask for fewer fields or a smaller page.");
    }

    const text = await response.text();
    const scrubbed = text.replaceAll(token, "[REDACTED]");

    if (!response.ok) throw new Error(`HTTP ${response.status}: ${scrubbed.slice(0, 500)}`);
    return scrubbed;
  },
});
