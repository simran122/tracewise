import { createHash } from "node:crypto";
import type { BriefCheck } from "../../shared/schemas/brief.js";
import type { Clock } from "../core/system.js";
import type { EventSource } from "../domain/run/run-events.js";
import { PiiMasker } from "./pii-masker.js";

/**
 * Per-run evidence ledger (P4d run 97dbc07c: specialists repeated 10 triage calls, the post-run Lead 22 of its own).
 * Every data-source read an agent makes is recorded here by the data-tool layer, keyed by tool + normalised
 * arguments; an exact repeat within the freshness window gets the earlier digest instead of a new query.
 *
 * Isolation (PLAN §8a-bis): an entry is a ≤200-character digest (redacted, PII-masked), never the raw output. The
 * agent that made a check and the Lead (the hub) get its digest on a repeat; another specialist gets it only once it
 * has been curated into the brief ("Already checked"); until then its repeat simply runs.
 */

/** The Lead's sessions (triage, synthesis, chat) are one actor; each repo's specialist is another. */
const LEAD = "lead";

const DIGEST_CHARS = 200;
const CHECK_CHARS = 120;
/** Lines of the Lead's ledger summary. */
const SUMMARY_LINES = 30;
/** A run keeps at most this many distinct checks (oldest dropped). */
const MAX_ENTRIES = 300;

export interface LedgerEntry {
  readonly seq: number;
  readonly key: string;
  readonly tool: string;
  /** The data source the check read (its `source` argument), when it names one. */
  readonly source: string | null;
  /** The check, short: tool and its arguments. */
  readonly check: string;
  readonly actor: string;
  readonly at: Date;
  /** ≤200 characters of the redacted result, or its error class (e.g. "SOURCE_UNREACHABLE (ECONNREFUSED)"). */
  readonly digest: string;
  readonly isError: boolean;
  /** Curated into the brief: every agent of the run may get it. */
  readonly shared: boolean;
}

export interface LedgerRecord {
  readonly tool: string;
  /** Parsed arguments (defaults applied), `refresh` left out. */
  readonly args: unknown;
  readonly source: EventSource | undefined;
  /** The redacted result the agent got. */
  readonly text: string;
  readonly isError: boolean;
  /** A typed error's class, used instead of the text (e.g. "SOURCE_UNREACHABLE (ECONNREFUSED)"). */
  readonly errorClass?: string;
}

/** Object keys sorted, strings trimmed, nulls and undefined dropped: equal queries give equal keys. */
const normalise = (value: unknown): unknown => {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(normalise);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, inner]) => inner !== null && inner !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, inner]) => [key, normalise(inner)]),
  );
};

/** The ledger key of one call: tool + normalised arguments (time-range arguments included, as given). */
export const ledgerKey = (tool: string, args: unknown): string =>
  `${tool} ${JSON.stringify(normalise(args))}`;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const masker = new PiiMasker([]);

/** What an entry may show another agent: one line, redacted upstream, PII-masked here, capped. */
const digestOf = (record: LedgerRecord): string =>
  record.errorClass ?? clip(String(masker.mask(oneLine(record.text))), DIGEST_CHARS);

const sourceArg = (args: unknown): string | null => {
  const source = (args as { readonly source?: unknown } | null)?.source;
  return typeof source === "string" ? source : null;
};

/** "mongo_find {collection: orders, filter: …}": the check without its source (shown beside it). */
const checkOf = (tool: string, args: unknown): string => {
  const rest = Object.fromEntries(
    Object.entries((normalise(args) ?? {}) as Record<string, unknown>).filter(([key]) => key !== "source"),
  );
  return clip(Object.keys(rest).length > 0 ? `${tool} ${JSON.stringify(rest)}` : tool, CHECK_CHARS);
};

const actorOf = (source: EventSource | undefined): string => source?.repoId ?? LEAD;

const actorLabel = (actor: string): string => (actor === LEAD ? "the Lead" : `the ${actor} agent`);

/** "06:30 UTC": agents and logs read UTC. */
export const clockTime = (at: Date): string => `${at.toISOString().slice(11, 16)} UTC`;

const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);

export class EvidenceLedger {
  private readonly runs = new Map<string, { seq: number; entries: Map<string, LedgerEntry> }>();

  constructor(
    private readonly clock: Clock,
    /** How long a check counts as fresh: a repeat within it gets the digest. */
    private readonly freshMs: number,
  ) {}

  /**
   * The earlier, still-fresh result of exactly this call that `source` may see, or null (then the call runs).
   */
  lookup(runId: string, tool: string, args: unknown, source: EventSource | undefined): LedgerEntry | null {
    const entry = this.runs.get(runId)?.entries.get(ledgerKey(tool, args));
    if (!entry || this.clock.now().getTime() - entry.at.getTime() > this.freshMs) return null;
    const actor = actorOf(source);
    return entry.actor === actor || actor === LEAD || entry.shared ? entry : null;
  }

  /** What an agent gets instead of re-running a check. */
  static repeatText(entry: LedgerEntry): string {
    const verb = entry.isError ? "Already tried" : "Already fetched";
    return (
      `${verb} at ${clockTime(entry.at)} (seq ${String(entry.seq)}) by ${actorLabel(entry.actor)}: ${entry.digest}. ` +
      "Pass refresh:true if the data may have changed."
    );
  }

  record(runId: string, record: LedgerRecord): LedgerEntry {
    const run = this.runs.get(runId) ?? { seq: 0, entries: new Map<string, LedgerEntry>() };
    this.runs.set(runId, run);
    run.seq += 1;
    const key = ledgerKey(record.tool, record.args);
    const entry: LedgerEntry = {
      seq: run.seq,
      key,
      tool: record.tool,
      source: sourceArg(record.args),
      check: checkOf(record.tool, record.args),
      actor: actorOf(record.source),
      at: this.clock.now(),
      digest: digestOf(record),
      isError: record.isError,
      shared: false,
    };
    // Re-inserted so the map stays in recency order (the oldest go first when it's full).
    run.entries.delete(key);
    run.entries.set(key, entry);
    for (const oldest of run.entries.keys()) {
      if (run.entries.size <= MAX_ENTRIES) break;
      run.entries.delete(oldest);
    }
    return entry;
  }

  /** Marks every check so far as shared and returns them for the brief's "Already checked". */
  curate(runId: string): BriefCheck[] {
    const run = this.runs.get(runId);
    if (!run) return [];
    return [...run.entries.values()].map((entry) => {
      run.entries.set(entry.key, { ...entry, shared: true });
      return {
        key: hashKey(entry.key),
        source: entry.source,
        check: entry.check,
        at: entry.at.toISOString(),
        result: entry.digest,
      };
    });
  }

  /** The full ledger, for the Lead only (the hub): newest last, capped. Empty when the run has none. */
  summary(runId: string): string {
    const entries = [...(this.runs.get(runId)?.entries.values() ?? [])].slice(-SUMMARY_LINES);
    return entries
      .map(
        (e) =>
          `- seq ${String(e.seq)} · ${clockTime(e.at)} · ${actorLabel(e.actor)} · ${e.source ?? "-"} · ${e.check} → ${e.digest}`,
      )
      .join("\n");
  }

  forget(runId: string): void {
    this.runs.delete(runId);
  }
}
