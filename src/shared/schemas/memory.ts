import { z } from "zod";
import { CONFIDENCE_LEVELS, ENVIRONMENT_KINDS } from "../constants.js";
import { rcaRootCauseSchema } from "./rca.js";

export const SEVERITIES = ["sev1", "sev2", "sev3", "sev4"] as const;
export const FIX_STATUSES = ["proposed", "applied", "partial", "none"] as const;

/** A past RCA found by fix memory: what broke, where, and how it was fixed. Links back to its run. */
export const pastFixSchema = z.strictObject({
  runId: z.string(),
  projectId: z.string(),
  environment: z.enum(ENVIRONMENT_KINDS),
  createdAt: z.string(),
  title: z.string(),
  summary: z.string(),
  severity: z.enum(SEVERITIES),
  confidence: z.enum(CONFIDENCE_LEVELS),
  rootCause: rcaRootCauseSchema,
  fixStatus: z.enum(FIX_STATUSES),
  fixes: z.array(z.string()),
});

export type PastFix = z.infer<typeof pastFixSchema>;

/** How past RCAs are framed for agents, wherever they appear: earlier runs, not facts about this one. */
export const PAST_RUNS_NOTE =
  "Past runs (fix memory), not this run: they may not apply now. Check each date and confidence, and verify before relying on one.";

/** Memory page sorts. `relevance` (best match first) applies only while searching. */
export const MEMORY_SORTS = ["relevance", "date", "severity", "title"] as const;
export type MemorySort = (typeof MEMORY_SORTS)[number];
export const SORT_DIRECTIONS = ["asc", "desc"] as const;
export type SortDirection = (typeof SORT_DIRECTIONS)[number];

export const MEMORY_PAGE_SIZES = [10, 20, 50] as const;

/** `GET /api/memory`: the Memory page's table. Filtered, sorted and paged on the server. */
export const memoryQuerySchema = z.strictObject({
  /** Omitted: every project. */
  projectId: z.string().min(1).optional(),
  /** Words to search; empty lists everything. */
  q: z.string().trim().max(300).default(""),
  environment: z.enum(ENVIRONMENT_KINDS).optional(),
  severity: z.enum(SEVERITIES).optional(),
  fixStatus: z.enum(FIX_STATUSES).optional(),
  sort: z.enum(MEMORY_SORTS).default("date"),
  dir: z.enum(SORT_DIRECTIONS).default("desc"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .refine((n) => (MEMORY_PAGE_SIZES as readonly number[]).includes(n), "10, 20 or 50")
    .default(20),
});

export type MemoryQuery = z.infer<typeof memoryQuerySchema>;

export const memoryPageSchema = z.strictObject({
  items: z.array(pastFixSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
});

export type MemoryPage = z.infer<typeof memoryPageSchema>;
