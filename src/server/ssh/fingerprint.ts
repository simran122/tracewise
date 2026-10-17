import { createHash } from "node:crypto";

/** `ssh-keygen -l` style: SHA256 of the raw public key, base64 without padding. Host keys and your own keys alike. */
export const sshFingerprint = (publicKey: Buffer): string =>
  `SHA256:${createHash("sha256").update(publicKey).digest("base64").replace(/=+$/, "")}`;
