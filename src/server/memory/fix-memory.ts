import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../../shared/constants.js";
import type {
  MemoryPage,
  MemoryQuery,
  MemorySort,
  PastFix,
  SortDirection,
} from "../../shared/schemas/memory.js";
import { type RcaReport, parseCodeLocation, rcaReportSchema } from "../../shared/schemas/rca.js";
import type { Observer } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import { errorMessage } from "../core/errors.js";
import { RcaReady, type RunEvent } from "../domain/run/run-events.js";
import type { Database } from "../persistence/database.js";

/**
 * Past-fix memory (PLAN §10): an FTS5 index over every finished RCA, per project. It holds only search text; the
 * RCA itself stays in `runs.rca_json`, so results always show the stored report.
 */
export const FIX_MEMORY_TABLE_SQL = `
  CREATE VIRTUAL TABLE fix_memory USING fts5(
    run_id UNINDEXED, project_id UNINDEXED, title, symptoms, root_cause, files, fix,
    tokenize = 'porter unicode61'
  );
`;

const INSERT_SQL = `INSERT INTO fix_memory (run_id, project_id, title, symptoms, root_cause, files, fix)
  VALUES (:run, :project, :title, :symptoms, :rootCause, :files, :fix)`;
const DELETE_SQL = "DELETE FROM fix_memory WHERE run_id = :run";

/** `repo:path:line` → `repo:path`, so files match whatever line they were at. */
const fileOf = (location: string): string => location.replace(/:\d+(?::\d+)?$/, "");

/** The root cause's file, when it is in code. */
const rootCauseFiles = (location: string): string[] => {
  const parts = parseCodeLocation(location);
  return parts ? [`${parts.repoId}:${parts.path}`] : [];
};

/** The searchable text of one RCA, by column. */
const document = (run: string, project: string, rca: RcaReport): Record<string, SQLInputValue> => ({
  run,
  project,
  title: rca.title,
  symptoms: [rca.summary, rca.impact.affected, ...rca.timeline.map((t) => t.event)].join("\n"),
  rootCause: [rca.rootCause.location, rca.rootCause.mechanism, ...rca.contributingFactors].join("\n"),
  files: [
    ...new Set([
      ...rootCauseFiles(rca.rootCause.location),
      ...rca.evidence.filter((e) => e.kind === "code").map((e) => fileOf(e.reference)),
      ...rca.fix.changes.map((c) => c.repoId),
    ]),
  ].join("\n"),
  fix: [...rca.fix.changes.map((c) => c.description), ...rca.fix.verification, ...rca.prevention].join("\n"),
});

/**
 * Only RCAs that found a root cause are remembered: an inconclusive one (sources unreachable, missing access) would
 * anchor later runs on "what blocked it" instead of a cause.
 */
export const isRememberable = (rca: RcaReport): boolean => rca.rootCause.kind !== "inconclusive";

/** Used by the migration that creates the table, to index RCAs saved before it existed. */
export const indexExistingRuns = (db: DatabaseSync): void => {
  const insert = db.prepare(INSERT_SQL);
  const runs = db.prepare("SELECT id, project_id, rca_json FROM runs WHERE rca_json IS NOT NULL").all();
  for (const row of runs) {
    const rca = rcaReportSchema.safeParse(JSON.parse(String(row["rca_json"])));
    if (rca.success && isRememberable(rca.data))
      insert.run(document(String(row["id"]), String(row["project_id"]), rca.data));
  }
};

/** Migration: drops inconclusive RCAs indexed before they were left out. */
export const FORGET_INCONCLUSIVE_SQL = `DELETE FROM fix_memory WHERE run_id IN (
  SELECT id FROM runs WHERE json_extract(rca_json, '$.rootCause.kind') = 'inconclusive')`;

/**
 * Words of a free-text query as an FTS5 expression: each word quoted (so FTS syntax like NEAR, OR, `*` or quotes in
 * the input is just text), prefix-matched, OR'd and ranked by bm25.
 */
export const ftsQuery = (text: string): string | null => {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [])].slice(0, 24);
  return words.length ? words.map((w) => `"${w}"*`).join(" OR ") : null;
};

const resultRow = z.object({
  run_id: z.string(),
  project_id: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  created_at: z.string(),
  rca_json: z.string(),
});

const toPastFix = (row: z.infer<typeof resultRow>): PastFix | null => {
  const rca = rcaReportSchema.safeParse(JSON.parse(row.rca_json));
  if (!rca.success) return null;
  return {
    runId: row.run_id,
    projectId: row.project_id,
    environment: row.environment,
    createdAt: row.created_at,
    title: rca.data.title,
    summary: rca.data.summary,
    severity: rca.data.impact.severity,
    confidence: rca.data.confidence,
    rootCause: rca.data.rootCause,
    fixStatus: rca.data.fix.status,
    fixes: rca.data.fix.changes.map((c) => `${c.repoId}: ${c.description}`),
  };
};

export interface SearchOptions {
  readonly limit: number;
  /** The asking run's own RCA never comes back as "similar". */
  readonly excludeRunId?: string;
}

/** Agents' side: the best matches in one project (triage's top 3, `memory_search`). */
export interface PastFixLookup {
  search(projectId: string, query: string, options: SearchOptions): PastFix[];
}

/** The Memory page's side: filtered, sorted, paged. */
export interface MemoryCatalog {
  browse(query: MemoryQuery): MemoryPage;
}

/** For the CLI, which keeps no history. */
export const NO_FIX_MEMORY: PastFixLookup = { search: () => [] };

/** bm25 with column weights (run_id, project_id unweighted; title and root cause count most). Lower is better. */
const RANK = "bm25(fix_memory, 0, 0, 5.0, 2.0, 4.0, 2.0, 1.0)";
const DIRECTION: Readonly<Record<SortDirection, string>> = { asc: "ASC", desc: "DESC" };

/** Sort → ORDER BY (lookup map of fixed SQL; never user text). Severity ranks sev1 highest, so desc = worst first. */
const ORDER_BY: Readonly<Record<MemorySort, (dir: SortDirection) => string>> = {
  relevance: () => `${RANK} ASC`,
  date: (dir) => `r.created_at ${DIRECTION[dir]}`,
  severity: (dir) =>
    `(5 - CAST(substr(json_extract(r.rca_json, '$.impact.severity'), 4) AS INTEGER)) ${DIRECTION[dir]}`,
  title: (dir) => `lower(json_extract(r.rca_json, '$.title')) ${DIRECTION[dir]}`,
};

const count = z.object({ n: z.number() });

export class FixMemory implements PastFixLookup, MemoryCatalog {
  constructor(private readonly db: Database) {}

  /** (Re)indexes one run from its stored RCA. No RCA: nothing to index. */
  indexRun(runId: string): void {
    const row = this.db.get(
      "SELECT project_id, rca_json FROM runs WHERE id = :run",
      z.object({ project_id: z.string(), rca_json: z.string().nullable() }),
      { run: runId },
    );
    const rca = row?.rca_json ? rcaReportSchema.safeParse(JSON.parse(row.rca_json)) : null;
    this.db.transaction(() => {
      this.db.run(DELETE_SQL, { run: runId });
      if (row && rca?.success && isRememberable(rca.data))
        this.db.run(INSERT_SQL, document(runId, row.project_id, rca.data));
    });
  }

  /** Best matches first. A query with no words finds nothing. */
  search(projectId: string, query: string, { limit, excludeRunId }: SearchOptions): PastFix[] {
    const match = ftsQuery(query);
    if (!match) return [];
    return this.db
      .all(
        `SELECT r.id AS run_id, r.project_id, r.environment, r.created_at, r.rca_json
         FROM fix_memory f JOIN runs r ON r.id = f.run_id
         WHERE fix_memory MATCH :match AND f.project_id = :project AND f.run_id != :exclude
           AND r.rca_json IS NOT NULL
         ORDER BY ${RANK} LIMIT :limit`,
        resultRow,
        { match, project: projectId, exclude: excludeRunId ?? "", limit },
      )
      .map(toPastFix)
      .filter((fix) => fix !== null);
  }

  browse(query: MemoryQuery): MemoryPage {
    const match = ftsQuery(query.q);
    // "Best match" needs search words; without them the list is by date.
    const sort: MemorySort = query.sort === "relevance" && !match ? "date" : query.sort;
    const from = match ? "fix_memory f JOIN runs r ON r.id = f.run_id" : "runs r";
    const where = [
      ...(match ? ["fix_memory MATCH :match"] : []),
      "r.rca_json IS NOT NULL",
      "(:project IS NULL OR r.project_id = :project)",
      "(:environment IS NULL OR r.environment = :environment)",
      "(:severity IS NULL OR json_extract(r.rca_json, '$.impact.severity') = :severity)",
      "(:fixStatus IS NULL OR json_extract(r.rca_json, '$.fix.status') = :fixStatus)",
    ].join(" AND ");
    const filters = {
      project: query.projectId ?? null,
      environment: query.environment ?? null,
      severity: query.severity ?? null,
      fixStatus: query.fixStatus ?? null,
      ...(match ? { match } : {}),
    };
    const total = this.db.get(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where}`, count, filters)?.n ?? 0;
    const items = this.db
      .all(
        `SELECT r.id AS run_id, r.project_id, r.environment, r.created_at, r.rca_json
         FROM ${from} WHERE ${where}
         ORDER BY ${ORDER_BY[sort](query.dir)}, r.created_at DESC
         LIMIT :limit OFFSET :offset`,
        resultRow,
        { ...filters, limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
      )
      .map(toPastFix)
      .filter((fix) => fix !== null);
    return { items, total, page: query.page, pageSize: query.pageSize };
  }
}

/**
 * Observer: indexes each RCA when it's ready. Subscribe it after RunManager, which saves the run (and its RCA) on the
 * same event.
 */
export class FixMemoryIndexer implements Observer<RunEvent> {
  constructor(
    private readonly memory: FixMemory,
    private readonly logger: Logger,
  ) {}

  notify(event: RunEvent): void {
    if (!(event instanceof RcaReady)) return;
    try {
      this.memory.indexRun(event.runId);
    } catch (error: unknown) {
      this.logger.error("Fix memory indexing failed", { runId: event.runId, error: errorMessage(error) });
    }
  }
}
