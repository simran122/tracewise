import crypto from "node:crypto";
import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import {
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
