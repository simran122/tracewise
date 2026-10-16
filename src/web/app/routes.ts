import { z } from "zod";

/** Search params are validated like any other external input. */
export const RUN_TABS = ["conversation", "rca", "evidence", "changes"] as const;
export type RunTab = (typeof RUN_TABS)[number];
export const runSearchSchema = z.object({ tab: z.enum(RUN_TABS).catch("conversation") });

/** General holds the project and its repos; Environments its URLs and access. Old `?tab=repos` links fall back to General. */
export const PROJECT_TABS = ["general", "environments"] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];
export const projectSearchSchema = z.object({ tab: z.enum(PROJECT_TABS).catch("general") });

/** Route id used by the editor to tell "new project" from an existing one. */
export const NEW_PROJECT_ID = "new";
