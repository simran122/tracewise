import { z } from "zod";
import { ENVIRONMENT_KINDS } from "../../shared/constants.js";
import {
  FIX_STATUSES,
  MEMORY_PAGE_SIZES,
  MEMORY_SORTS,
  SEVERITIES,
  SORT_DIRECTIONS,
} from "../../shared/schemas/memory.js";

/** Search params are validated like any other external input. */
export const RUN_TABS = ["conversation", "rca", "evidence", "changes"] as const;
export type RunTab = (typeof RUN_TABS)[number];
export const runSearchSchema = z.object({ tab: z.enum(RUN_TABS).catch("conversation") });

/** General holds the project and its repos; Environments its URLs and access. Old `?tab=repos` links fall back to General. */
export const PROJECT_TABS = ["general", "environments", "apis"] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];
export const projectSearchSchema = z.object({ tab: z.enum(PROJECT_TABS).catch("general") });

/** Route id used by the editor to tell "new project" from an existing one. */
export const NEW_PROJECT_ID = "new";

/** The Memory table's view lives in the URL, so Back from a run returns to the same search, filters, sort and page. */
export const memorySearchSchema = z.object({
  q: z.string().max(300).catch(""),
  environment: z.enum(ENVIRONMENT_KINDS).optional().catch(undefined),
  severity: z.enum(SEVERITIES).optional().catch(undefined),
  fixStatus: z.enum(FIX_STATUSES).optional().catch(undefined),
  sort: z.enum(MEMORY_SORTS).catch("date"),
  dir: z.enum(SORT_DIRECTIONS).catch("desc"),
  page: z.coerce.number().int().min(1).catch(1),
  pageSize: z.coerce
    .number()
    .refine((n) => (MEMORY_PAGE_SIZES as readonly number[]).includes(n))
    .catch(20),
});
export type MemorySearch = z.infer<typeof memorySearchSchema>;
