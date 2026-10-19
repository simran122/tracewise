import { z } from "zod";
import { type KeyPlacement, keyPlacementSchema } from "../../shared/schemas/data-source.js";
import type { Clock } from "../core/system.js";
import type { Database } from "../persistence/database.js";

/**
 * What runs learned about a provider's API: notes from its docs (reused instead of the docs), how it takes its key,
 * and its address once you confirmed it in chat. Shared by every project using that provider.
 */
export interface SavedApiDocs {
  readonly provider: string;
  /** Empty until an agent saves notes. */
  readonly notes: string;
  readonly keyAs: KeyPlacement | null;
  /** Null until you confirm an address an agent found. */
  readonly baseUrl: string | null;
  readonly savedAt: string;
}

export interface ApiDocs {
  get(provider: string): SavedApiDocs | null;
  /** Everything agents have learned about API providers, newest first. */
  list(): SavedApiDocs[];
  /** The address you confirmed, or null. */
  addressOf(provider: string): string | null;
  saveNotes(provider: string, notes: string, keyAs: KeyPlacement | null): SavedApiDocs;
  /** Only after you confirmed it (a confirmation tool). */
  saveAddress(provider: string, baseUrl: string): SavedApiDocs;
  /** Forget a provider's saved notes and address; agents re-read its docs on the next run. */
  forget(provider: string): void;
}

const row = z.object({
  provider: z.string(),
  notes: z.string(),
  key_as_json: z.string().nullable(),
  base_url: z.string().nullable(),
  saved_at: z.string(),
});

/** One entry per provider, matched by name in any case: "Acme DSP" and "acme dsp" share it. */
const providerKey = (provider: string): string => provider.trim().toLowerCase();

const parseKeyAs = (json: string | null): KeyPlacement | null => {
  if (json === null) return null;
  const parsed = keyPlacementSchema.safeParse(JSON.parse(json));
  return parsed.success ? parsed.data : null;
};

export class ApiDocsStore implements ApiDocs {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  get(provider: string): SavedApiDocs | null {
    const found = this.db.get("SELECT * FROM api_docs WHERE provider = :provider", row, {
      provider: providerKey(provider),
    });
    return found
      ? {
          provider,
          notes: found.notes,
          keyAs: parseKeyAs(found.key_as_json),
          baseUrl: found.base_url,
          savedAt: found.saved_at,
        }
      : null;
  }

  list(): SavedApiDocs[] {
    return this.db.all("SELECT * FROM api_docs ORDER BY saved_at DESC", row).map((r) => ({
      provider: r.provider,
      notes: r.notes,
      keyAs: parseKeyAs(r.key_as_json),
      baseUrl: r.base_url,
      savedAt: r.saved_at,
    }));
  }

  addressOf(provider: string): string | null {
    return this.get(provider)?.baseUrl ?? null;
  }

  forget(provider: string): void {
    this.db.run("DELETE FROM api_docs WHERE provider = :provider", { provider: providerKey(provider) });
  }

  saveNotes(provider: string, notes: string, keyAs: KeyPlacement | null): SavedApiDocs {
    this.db.run(
      `INSERT INTO api_docs (provider, notes, key_as_json, saved_at) VALUES (:provider, :notes, :keyAs, :now)
       ON CONFLICT (provider) DO UPDATE SET
         notes = excluded.notes, key_as_json = excluded.key_as_json, saved_at = excluded.saved_at`,
      {
        provider: providerKey(provider),
        notes,
        keyAs: keyAs ? JSON.stringify(keyAs) : null,
        now: this.now(),
      },
    );
    return this.require(provider);
  }

  saveAddress(provider: string, baseUrl: string): SavedApiDocs {
    this.db.run(
      `INSERT INTO api_docs (provider, notes, base_url, saved_at) VALUES (:provider, '', :baseUrl, :now)
       ON CONFLICT (provider) DO UPDATE SET base_url = excluded.base_url, saved_at = excluded.saved_at`,
      { provider: providerKey(provider), baseUrl, now: this.now() },
    );
    return this.require(provider);
  }

  private require(provider: string): SavedApiDocs {
    const saved = this.get(provider);
    if (!saved) throw new Error(`Couldn't save ${provider}'s API notes.`);
    return saved;
  }

  private now(): string {
    return this.clock.now().toISOString();
  }
}
