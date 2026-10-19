import type { QueryKey } from "@tanstack/react-query";

/** Query keys in one place so invalidation stays consistent. */
export const queryKeys = {
  projects: ["projects"] as const,
  runs: (projectId?: string): QueryKey =>
    projectId ? (["runs", { projectId }] as const) : (["runs"] as const),
  runHistory: (query: unknown): QueryKey => ["runs", "history", query],
  run: (id: string) => ["run", id] as const,
  runEvents: (id: string) => ["run", id, "events"] as const,
  /** Text agents are still writing (live only, never fetched). */
  runDrafts: (id: string) => ["drafts", id] as const,
  approvals: (status?: string): QueryKey =>
    status ? (["approvals", { status }] as const) : (["approvals"] as const),
  settings: ["settings"] as const,
  claude: ["claude"] as const,
  healthNotices: ["health-notices"] as const,
  apiDocs: ["api-docs"] as const,
  memory: (query?: unknown): QueryKey => (query ? ["memory", query] : ["memory"]),
};
