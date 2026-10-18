import crypto from "node:crypto";
import { z } from "zod";
import type { EnvironmentKind } from "../../shared/constants.js";
import { type ApiEndpoint, keyPlacementSchema } from "../../shared/schemas/data-source.js";
import {
  KMS_KEY_LENGTHS,
  type KmsAlgorithm,
  type KmsKeyStatus,
  kmsDecryptInputSchema,
} from "../../shared/schemas/kms.js";
import { errorWithCause } from "../core/errors.js";
import type { SecretStore } from "../core/keychain.js";
import type { Clock } from "../core/system.js";
import type { DataSourceStore } from "../persistence/data-source-store.js";
import type { Database } from "../persistence/database.js";
import { apiRequest, getOnce } from "./connectors/api.js";
import type { DataTool } from "./data-tools.js";

const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;

const kmsAccount = (projectId: string, environment: string): string =>
  `${projectId}/${environment}/kms/masterKey`;

export function decryptAes256Gcm(masterKey: Buffer, ciphertext: Buffer, aad?: string): string {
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

const hostRow = z.object({ host: z.string() });

/** A bare host name ("graph.facebook.com"), or null when it's anything else (port, path, scheme). */
const parseHost = (raw: string): string | null => {
  const host = raw.trim().toLowerCase();
  if (!URL.canParse(`https://${host}`)) return null;
  const url = new URL(`https://${host}`);
  return url.host === host && url.pathname === "/" ? host : null;
};

export type KmsDecryptInput = z.infer<typeof kmsDecryptInputSchema>;

export class KmsService {
  constructor(
    private readonly secrets: SecretStore,
    private readonly store: DataSourceStore,
    private readonly db: Database,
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
    const updatedAt = this.store.credentialSavedAt(kmsAccount(projectId, environment));
    return { saved: updatedAt !== null, updatedAt };
  }

  async getKey(projectId: string, environment: EnvironmentKind): Promise<string | null> {
    return this.secrets.get(kmsAccount(projectId, environment));
  }

  /** Clears every KMS key and approved host for a project (used when the project is deleted). */
  async removeProject(projectId: string, environments: readonly EnvironmentKind[]): Promise<void> {
    for (const environment of environments) await this.clearKey(projectId, environment);
    this.db.run("DELETE FROM kms_hosts WHERE project_id = :projectId", { projectId });
  }

  async decrypt(projectId: string, environment: EnvironmentKind, input: KmsDecryptInput): Promise<string> {
    const hex = await this.getKey(projectId, environment);
    if (!hex) {
      throw new Error(
        `No KMS key saved for the ${environment} environment. Ask the user to add one in the project settings.`,
      );
    }
    const masterKey = parseKey(hex, input.algorithm);
    try {
      return decryptAes256Gcm(masterKey, Buffer.from(input.ciphertext, "base64"), input.aad);
    } catch {
      throw new Error(
        "Couldn't decrypt: wrong AAD, a different key, or not iv || data || tag. Check how the project's code encrypts it.",
      );
    }
  }

  /** Only after you confirmed it in chat (kms_allow_host). */
  allowHost(projectId: string, host: string): void {
    this.db.run(
      `INSERT INTO kms_hosts (project_id, host, confirmed_at) VALUES (:projectId, :host, :now)
       ON CONFLICT (project_id, host) DO UPDATE SET confirmed_at = excluded.confirmed_at`,
      { projectId, host, now: this.clock.now().toISOString() },
    );
  }

  allowedHosts(projectId: string): string[] {
    return this.db
      .all("SELECT host FROM kms_hosts WHERE project_id = :projectId ORDER BY host", hostRow, { projectId })
      .map((r) => r.host);
  }
}

/** What a decrypted value looks like, so an agent can tell it found the right field and AAD. */
const shapeOf = (value: string): "jwt" | "json" | "opaque" => {
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return "jwt";
  try {
    JSON.parse(value);
    return "json";
  } catch {
    return "opaque";
  }
};

export const kmsVerifyTool = (kms: KmsService): DataTool => ({
  name: "kms_verify",
  description:
    "Checks that a base64 ciphertext from the database decrypts with this environment's KMS key (AES-256-GCM) and " +
    "the AAD you pass. Returns its length and shape, never the value. Read the project's code for the AAD pattern. " +
    "Then call the API with kms_fetch.",
  input: kmsDecryptInputSchema,
  run: async (raw, context) => {
    const value = await kms.decrypt(context.projectId, context.environment, raw as KmsDecryptInput);
    return JSON.stringify({ decrypted: true, length: value.length, shape: shapeOf(value) });
  },
});

export const kmsAllowHostTool = (kms: KmsService): DataTool => ({
  name: "kms_allow_host",
  description:
    "Asks the user to approve an API host for kms_fetch (e.g. graph.facebook.com). Decrypted credentials go only " +
    "to hosts the user approved for this project. Approved once, it stays approved.",
  input: z.strictObject({
    host: z
      .string()
      .max(253)
      .refine((h) => parseHost(h) !== null, "A host name only, e.g. graph.facebook.com")
      .describe("The API's host name, from the project's code or the API docs"),
    reason: z.string().trim().min(5).max(300).describe("Which credential goes there and why, one sentence"),
  }),
  confirm: (raw) => {
    const { host, reason } = raw as { readonly host: string; readonly reason: string };
    return `Let agents send decrypted credentials from your database to ${parseHost(host) ?? host}? ${reason}`;
  },
  // Already approved for this project (another agent asked first): don't ask again.
  settled: (raw, scope) => {
    const host = parseHost((raw as { readonly host: string }).host);
    return host !== null && kms.allowedHosts(scope.projectId).includes(host);
  },
  run: (raw, context) => {
    const host = parseHost((raw as { readonly host: string }).host) ?? "";
    kms.allowHost(context.projectId, host);
    return Promise.resolve(`${host} is approved for kms_fetch in this project.`);
  },
});

const REDACTED = "[REDACTED]";

/** The token as it may come back: raw, URL-encoded, form-encoded. */
const scrubber = (token: string): ((text: string) => string) => {
  const forms = [...new Set([token, encodeURIComponent(token), new URLSearchParams({ t: token }).toString().slice(2)])];
  return (text) => forms.reduce((out, form) => out.replaceAll(form, REDACTED), text);
};

export const kmsFetchTool = (kms: KmsService): DataTool => ({
  name: "kms_fetch",
  description:
    "GETs an HTTPS API with a credential from the database: decrypts the ciphertext with this environment's KMS key " +
    "and adds it to the request server-side. You never see the token. The host must be approved first " +
    "(kms_allow_host). Works for any API: Meta, Google Ads, DV360, TikTok…",
  input: kmsDecryptInputSchema.extend({
    url: z
      .url({ protocol: /^https$/ })
      .max(2000)
      .describe("Full https URL, e.g. https://graph.facebook.com/v21.0/act_123/insights"),
    key_as: keyPlacementSchema
      .default({ in: "header", name: "Authorization", prefix: "Bearer" })
      .describe(
        'Where the token goes, from the API docs: {"in":"header","name":"Authorization","prefix":"Bearer"} or ' +
          '{"in":"query","name":"access_token"}',
      ),
    query: z
      .record(z.string().min(1).max(100), z.union([z.string().max(4000), z.number(), z.boolean()]))
      .optional()
      .describe('Query parameters, e.g. {"fields":"impressions,spend","time_increment":1}'),
  }),
  run: async (raw, context) => {
    const args = raw as KmsDecryptInput & {
      readonly url: string;
      readonly key_as: z.infer<typeof keyPlacementSchema>;
      readonly query?: Readonly<Record<string, string | number | boolean>>;
    };
    const target = new URL(args.url);
    if (target.username || target.password || target.hash) throw new Error("No user, password or # in the URL.");
    if (!kms.allowedHosts(context.projectId).includes(target.host)) {
      throw new Error(
        `${target.host} isn't approved for credentials yet: call kms_allow_host with it; the user confirms it in chat.`,
      );
    }
    const token = await kms.decrypt(context.projectId, context.environment, args);
    const scrub = scrubber(token);
    const endpoint: ApiEndpoint = {
      label: target.host,
      baseUrl: target.origin,
      key: args.key_as,
      docsUrl: "",
      testPath: "/",
    };
    const query = { ...Object.fromEntries(target.searchParams), ...args.query };
    try {
      return scrub(JSON.stringify(await getOnce(apiRequest(endpoint, token, target.pathname, query))));
    } catch (error: unknown) {
      throw new Error(scrub(errorWithCause(error)));
    }
  },
});
