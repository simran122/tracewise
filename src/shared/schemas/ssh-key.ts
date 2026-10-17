import { z } from "zod";

/**
 * An SSH key saved once and used by any number of server data sources. The private key and passphrase live only in
 * the Keychain; the API returns the name, type and public fingerprint (what `ssh-keygen -lf key.pub` prints).
 */
export const sshKeyDtoSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  keyType: z.string(),
  fingerprint: z.string(),
  isDefault: z.boolean(),
  /** Server sources using it, as "Project · env · name". */
  usedBy: z.array(z.string()),
  createdAt: z.string(),
});
export type SshKeyDto = z.infer<typeof sshKeyDtoSchema>;

const name = z.string().trim().min(1, "Give it a name").max(60);
const passphrase = z.string().max(1000).optional();

/** Paste a key. */
export const saveSshKeyRequestSchema = z.strictObject({
  name,
  privateKey: z.string().trim().min(1, "Paste the private key").max(20_000),
  passphrase,
});

/** Import a key file from your ~/.ssh folder (the server reads it; it never passes through the browser). */
export const importSshKeyRequestSchema = z.strictObject({
  name,
  file: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "A file name in ~/.ssh"),
  passphrase,
});

export type SaveSshKeyRequest = z.infer<typeof saveSshKeyRequestSchema>;
export type ImportSshKeyRequest = z.infer<typeof importSshKeyRequestSchema>;

/** Private key files found in ~/.ssh (names only). */
export const sshKeyFilesSchema = z.array(z.string());
