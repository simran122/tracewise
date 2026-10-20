import type { QueryKey } from "@tanstack/react-query";

/** Query keys in one place so invalidation stays consistent. */
export const queryKeys = {
  projects: ["projects"] as const,
  runs: (projectId?: string): QueryKey =>
    projectId ? (["runs", { projectId }] as const) : (["runs"] as const),
  runHistory: (query: unknown): QueryKey => ["runs", "history", query],
  run: (id: string) => ["run", id] as const,
  /** What Fix it would edit (its confirmation), read fresh each time it opens. */
  fixPreview: (id: string) => ["run", id, "fix-preview"] as const,
  runEvents: (id: string) => ["run", id, "events"] as const,
  /** Text agents are still writing (live only, never fetched). */
  runDrafts: (id: string) => ["drafts", id] as const,
  approvals: (status?: string): QueryKey =>
    status ? (["approvals", { status }] as const) : (["approvals"] as const),
  settings: ["settings"] as const,
  claude: ["claude"] as const,
  healthNotices: ["health-notices"] as const,
  apiDocs: ["api-docs"] as const,
  jiraMyWork: (projectKey?: string): QueryKey =>
    projectKey ? (["jira", "my-work", { projectKey }] as const) : (["jira", "my-work"] as const),
  jiraConnection: ["jira", "connection"] as const,
  bitbucket: ["bitbucket"] as const,
  projectCredentials: (projectId: string): QueryKey => ["projects", projectId, "credentials"],
  memory: (query?: unknown): QueryKey => (query ? ["memory", query] : ["memory"]),
};
