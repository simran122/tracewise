import { z } from "zod";

export const KMS_ALGORITHMS = ["aes-256-gcm"] as const;
export type KmsAlgorithm = (typeof KMS_ALGORITHMS)[number];

export const KMS_ALGORITHM_LABELS: Readonly<Record<KmsAlgorithm, string>> = {
  "aes-256-gcm": "AES-256-GCM",
};

export const KMS_KEY_LENGTHS: Readonly<Record<KmsAlgorithm, number>> = {
  "aes-256-gcm": 32,
};

export const kmsDecryptInputSchema = z.strictObject({
  ciphertext: z
    .string()
    .min(1)
    .describe("Base64-encoded ciphertext (iv || encrypted || authTag)"),
  algorithm: z.enum(KMS_ALGORITHMS).default("aes-256-gcm").describe("Encryption algorithm"),
  aad: z
    .string()
    .max(1000)
    .optional()
    .describe("Additional authenticated data (AAD) string, if the encryption used one"),
});

export type KmsDecryptInput = z.infer<typeof kmsDecryptInputSchema>;

export const kmsKeyStatusSchema = z.strictObject({
  saved: z.boolean(),
  updatedAt: z.string().nullable(),
});

export type KmsKeyStatus = z.infer<typeof kmsKeyStatusSchema>;

export const saveKmsKeyRequestSchema = z.strictObject({
  value: z
    .string()
    .min(1)
    .max(200)
    .describe("The master key (hex string)"),
});
