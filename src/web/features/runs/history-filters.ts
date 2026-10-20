import type { EnvironmentKind, TriggerKind } from "../../../shared/constants.js";
import type { RunListQuery } from "../../../shared/schemas/api.js";
import type { RunStatusDto } from "../../../shared/schemas/events.js";
import { Store } from "../../shared/lib/store.js";

export const ANY = "any";

/** Status filter groups (lookup map) → the statuses each one sends to the server. */
export const STATUS_GROUPS = {
  live: {
    label: "Running",
    statuses: ["queued", "triage", "repoInvestigation", "rcaSynthesis", "pausedForUsageLimit"],
  },
  needsYou: {
    label: "Needs you",
    statuses: ["awaitingSandboxChoice", "awaitingSourceCheck", "awaitingApproval", "awaitingUserReply"],
  },
  succeeded: { label: "RCA ready", statuses: ["succeeded"] },
  ended: { label: "Failed or stopped", statuses: ["failed", "stopped", "timedOut"] },
} as const satisfies Readonly<
  Record<string, { readonly label: string; readonly statuses: readonly RunStatusDto[] }>
>;

export type StatusGroup = keyof typeof STATUS_GROUPS;

export interface HistoryFilters {
  readonly environment: EnvironmentKind | typeof ANY;
  readonly status: StatusGroup | typeof ANY;
  readonly trigger: TriggerKind | typeof ANY;
}

export const NO_FILTERS: HistoryFilters = { environment: ANY, status: ANY, trigger: ANY };

export const historyFilters = new Store<HistoryFilters>(NO_FILTERS);

export const activeFilterCount = (filters: HistoryFilters): number =>
  Object.values(filters).filter((value) => value !== ANY).length;

/** Filters → the API query (the server filters, so history beyond the first page is searchable). */
export const toRunQuery = (filters: HistoryFilters, projectId: string | null): RunListQuery => ({
  ...(projectId ? { projectId } : {}),
  ...(filters.environment === ANY ? {} : { environment: filters.environment }),
  ...(filters.trigger === ANY ? {} : { trigger: filters.trigger }),
  ...(filters.status === ANY ? {} : { status: [...STATUS_GROUPS[filters.status].statuses] }),
  limit: 300,
});
