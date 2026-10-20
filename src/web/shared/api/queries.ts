import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import {
  type ApprovalDto,
  approvalDtoSchema,
  type DecisionRequest,
  type FixPreview,
  fixPreviewSchema,
  type HealthNotice,
  healthNoticeSchema,
  type JiraRunPrep,
  jiraRunPrepSchema,
  type RunDetail,
  type RunListQuery,
  runDetailSchema,
  type RunSummary,
  runSummarySchema,
  type StartRunRequest,
} from "../../../shared/schemas/api.js";
import {
  type JiraConnection,
  type JiraTicketSummary,
  jiraConnectionSchema,
  jiraTicketSummarySchema,
} from "../../../shared/schemas/jira.js";
import type { JiraDraftRequest } from "../../../shared/schemas/jira-actions.js";
import type { SourceCheckAction } from "../../../shared/schemas/source-health.js";
import { type BitbucketStatus, bitbucketStatusSchema } from "../../../shared/schemas/bitbucket.js";
import {
  type AddCredential,
  type ProjectCredentialDto,
  projectCredentialSchema,
} from "../../../shared/schemas/credential.js";
import { type ProjectDto, projectSchema } from "../../../shared/schemas/project.js";
import { type SavedApiDocs, savedApiDocsSchema } from "../../../shared/schemas/data-source.js";
import { type AppSettings, appSettingsSchema } from "../../../shared/schemas/settings.js";
import { type ClaudeStatus, claudeStatusSchema } from "../../../shared/schemas/claude.js";
import type { RunMode } from "../../../shared/constants.js";
import type { StopHow } from "../../../shared/schemas/lead.js";
import { RUN_STATUS } from "../lib/status.js";
import { request, requestVoid } from "./http.js";
import { queryKeys } from "./keys.js";

export interface DecideApproval {
  readonly id: string;
  readonly decision: DecisionRequest;
}

export const useProjects = (): UseQueryResult<ProjectDto[]> =>
  useQuery({
    queryKey: queryKeys.projects,
    queryFn: ({ signal }) => request("/api/projects", z.array(projectSchema), { signal }),
  });

export const useRuns = (): UseQueryResult<RunSummary[]> =>
  useQuery({
    queryKey: queryKeys.runs(),
    queryFn: ({ signal }) => request("/api/runs", z.array(runSummarySchema), { signal }),
  });

const toSearch = (query: RunListQuery): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  return params.toString();
};

/** Filtered history (Runs page). Lives under the "runs" key, so run changes refresh it too. */
export const useRunHistory = (query: RunListQuery): UseQueryResult<RunSummary[]> =>
  useQuery({
    queryKey: queryKeys.runHistory(query),
    queryFn: ({ signal }) => request(`/api/runs?${toSearch(query)}`, z.array(runSummarySchema), { signal }),
    placeholderData: (previous) => previous,
  });

export const useRun = (id: string): UseQueryResult<RunDetail> =>
  useQuery({
    queryKey: queryKeys.run(id),
    queryFn: ({ signal }) => request(`/api/runs/${encodeURIComponent(id)}`, runDetailSchema, { signal }),
  });

export const usePendingApprovals = (): UseQueryResult<ApprovalDto[]> =>
  useQuery({
    queryKey: queryKeys.approvals("pending"),
    queryFn: ({ signal }) => request("/api/approvals?status=pending", z.array(approvalDtoSchema), { signal }),
  });

export const useSettings = (): UseQueryResult<AppSettings> =>
  useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => request("/api/settings", appSettingsSchema, { signal }),
    staleTime: Infinity,
  });

/** The zone times are shown in: yours from Settings, else the browser's. */
export const useTimeZone = (): string =>
  useSettings().data?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Claude Code's sign-in; kept fresh by the app stream, so it never polls. */
export const useClaudeStatus = (): UseQueryResult<ClaudeStatus> =>
  useQuery({
    queryKey: queryKeys.claude,
    queryFn: ({ signal }) => request("/api/claude", claudeStatusSchema, { signal }),
    staleTime: Infinity,
  });

export const useCheckClaude = (): UseMutationResult<ClaudeStatus, Error, void> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => request("/api/claude/check", claudeStatusSchema, { method: "POST" }),
    onSuccess: (status) => {
      client.setQueryData(queryKeys.claude, status);
    },
  });
};

export const useStartRun = (): UseMutationResult<RunSummary, Error, StartRunRequest> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: StartRunRequest) => request("/api/runs", runSummarySchema, { method: "POST", body }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.runs() }),
  });
};

export const useStopRun = (): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => requestVoid(`/api/runs/${encodeURIComponent(id)}/stop`, { method: "POST" }),
    onSuccess: (_void, id) => client.invalidateQueries({ queryKey: queryKeys.run(id) }),
  });
};

export const useDeleteRun = (): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => requestVoid(`/api/runs/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: (_void, id) => {
      // Drop the deleted run's cached detail and events so nothing tries to refetch a gone run.
      client.removeQueries({ queryKey: queryKeys.run(id) });
      void client.invalidateQueries({ queryKey: queryKeys.runs() });
    },
  });
};

export const useHealthNotices = (): UseQueryResult<HealthNotice[]> =>
  useQuery({
    queryKey: queryKeys.healthNotices,
    queryFn: ({ signal }) => request("/api/health-notices", z.array(healthNoticeSchema), { signal }),
  });

export const useStartSelfHeal = (): UseMutationResult<RunSummary, Error, void> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => request("/api/self-heal", runSummarySchema, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.runs() }),
  });
};

export const useRestartForSelfHeal = (): UseMutationResult<void, Error, void> =>
  useMutation({
    mutationFn: () => requestVoid("/api/self-heal/restart", { method: "POST" }),
  });

export const useDismissHealthNotice = (): UseMutationResult<void, Error, number> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => requestVoid(`/api/health-notices/${String(id)}/dismiss`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.healthNotices }),
  });
};

export const useDecideApproval = (): UseMutationResult<ApprovalDto, Error, DecideApproval> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision }: DecideApproval) =>
      request(`/api/approvals/${encodeURIComponent(id)}/decision`, approvalDtoSchema, {
        method: "POST",
        body: decision,
      }),
    onSuccess: (approval) =>
      Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.approvals() }),
        client.invalidateQueries({ queryKey: queryKeys.run(approval.runId) }),
      ]),
  });
};

const JIRA_KINDS = "jiraComment,jiraTransition";

/** Approved Jira updates (PLAN §9.3), newest first: the Approvals page shows the ones that didn't send. */
export const useJiraUpdates = (): UseQueryResult<ApprovalDto[]> =>
  useQuery({
    queryKey: queryKeys.approvals("approved-jira"),
    queryFn: ({ signal }) =>
      request(`/api/approvals?status=approved&kinds=${JIRA_KINDS}`, z.array(approvalDtoSchema), { signal }),
  });

/** Send again on a Jira update that failed: only ever on your click. */
export const useSendJiraAgain = (): UseMutationResult<ApprovalDto, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      request(`/api/approvals/${encodeURIComponent(id)}/send`, approvalDtoSchema, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.approvals() }),
  });
};

/** "Draft to Jira" on a run's RCA; the draft then waits in Approvals. */
export const useDraftToJira = (runId: string): UseMutationResult<ApprovalDto, Error, JiraDraftRequest> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: JiraDraftRequest) =>
      request(`/api/runs/${encodeURIComponent(runId)}/jira-drafts`, approvalDtoSchema, {
        method: "POST",
        body,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.approvals() }),
  });
};

/** Taken at once; the Lead's answer arrives over the run's event stream. */
export const useSendMessage = (runId: string): UseMutationResult<void, Error, string> =>
  useMutation({
    mutationFn: (text: string) =>
      requestVoid(`/api/runs/${encodeURIComponent(runId)}/messages`, { method: "POST", body: { text } }),
  });

/** "Report now" / "Stop" on one agent of a live run; its lane shows what happens next. */
export const useStopAgent = (
  runId: string,
): UseMutationResult<void, Error, { readonly repoId: string; readonly how: StopHow }> =>
  useMutation({
    mutationFn: ({ repoId, how }: { readonly repoId: string; readonly how: StopHow }) =>
      requestVoid(`/api/runs/${encodeURIComponent(runId)}/agents/${encodeURIComponent(repoId)}/stop`, {
        method: "POST",
        body: { how },
      }),
  });

export const useStopMessage = (runId: string): UseMutationResult<void, Error, void> =>
  useMutation({
    mutationFn: () => requestVoid(`/api/runs/${encodeURIComponent(runId)}/messages/stop`, { method: "POST" }),
  });

export const useChooseSandbox = (runId: string): UseMutationResult<void, Error, boolean> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      requestVoid(`/api/runs/${encodeURIComponent(runId)}/sandbox`, { method: "POST", body: { enabled } }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.run(runId) }),
  });
};

/** "Can't reach: …": Retry tests the sources again; Continue goes on without them. */
export const useAnswerSourceCheck = (runId: string): UseMutationResult<void, Error, SourceCheckAction> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (action: SourceCheckAction) =>
      requestVoid(`/api/runs/${encodeURIComponent(runId)}/sources`, { method: "POST", body: { action } }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.run(runId) }),
  });
};

/** Fix it's confirmation: the repos it edits and their uncommitted or unpushed work, read when it opens. */
export const useFixPreview = (runId: string, enabled: boolean): UseQueryResult<FixPreview> =>
  useQuery({
    queryKey: queryKeys.fixPreview(runId),
    queryFn: ({ signal }) =>
      request(`/api/runs/${encodeURIComponent(runId)}/fix`, fixPreviewSchema, { signal }),
    enabled,
    staleTime: 0,
    gcTime: 0,
  });

/** "Fix it" / `/fix`: the run's specialists apply the RCA's change in their repos. */
export const useFixRun = (runId: string): UseMutationResult<RunSummary, Error, void> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      request(`/api/runs/${encodeURIComponent(runId)}/fix`, runSummarySchema, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.run(runId) }),
  });
};

/** `/mode manual|auto`: the run's next permission prompts follow it. */
export const useChangeMode = (runId: string): UseMutationResult<RunSummary, Error, RunMode> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mode: RunMode) =>
      request(`/api/runs/${encodeURIComponent(runId)}/mode`, runSummarySchema, {
        method: "POST",
        body: { mode },
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.run(runId) }),
  });
};

/** Creates a project; the server refuses (409) an id that already exists instead of replacing it. */
export const useCreateProject = (): UseMutationResult<{ id: string }, Error, ProjectDto> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (project: ProjectDto) =>
      request("/api/projects", z.object({ id: z.string() }), { method: "POST", body: project }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projects }),
  });
};

export const useSaveProject = (): UseMutationResult<void, Error, ProjectDto> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (project: ProjectDto) =>
      requestVoid(`/api/projects/${encodeURIComponent(project.id)}`, { method: "PUT", body: project }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projects }),
  });
};

/**
 * Your open Jira bugs for the "My work" page. The last list always shows while a refetch runs (`isPending` is only
 * the very first load), so coming back to the page is instant. With Tracewise's own Atlassian login a read takes
 * ~0.5 s, so the list is refetched on each visit; through the Claude proxy (seconds, on your subscription) it's kept
 * a while longer.
 */
export const useJiraMyWork = (projectKey?: string): UseQueryResult<JiraTicketSummary[]> => {
  const direct = useJiraConnection().data?.connected === true;
  return useQuery({
    queryKey: queryKeys.jiraMyWork(projectKey),
    queryFn: ({ signal }) =>
      request(
        projectKey ? `/api/jira/my-work?project=${encodeURIComponent(projectKey)}` : "/api/jira/my-work",
        z.array(jiraTicketSummarySchema),
        { signal },
      ),
    staleTime: direct ? 15_000 : 5 * 60_000,
  });
};

/** Tracewise's own Atlassian login (Settings → Jira); kept fresh by the app stream's `jira` event, no polling. */
export const useJiraConnection = (): UseQueryResult<JiraConnection> =>
  useQuery({
    queryKey: queryKeys.jiraConnection,
    queryFn: ({ signal }) => request("/api/jira/connection", jiraConnectionSchema, { signal }),
    staleTime: Infinity,
  });

/** Opens Atlassian's consent page (the server does); the result arrives as a `jira` app event. */
export const useConnectJira = (): UseMutationResult<void, Error, void> =>
  useMutation({ mutationFn: () => requestVoid("/api/jira/connect", { method: "POST" }) });

export const useDisconnectJira = (): UseMutationResult<void, Error, void> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => requestVoid("/api/jira/connection", { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.jiraConnection }),
  });
};

/** "Debug this": resolve a ticket to a project + pre-filled problem (ownership checked server-side). */
export const usePrepareJiraRun = (): UseMutationResult<JiraRunPrep, Error, string> =>
  useMutation({
    mutationFn: (key: string) =>
      request(`/api/jira/tickets/${encodeURIComponent(key)}/prepare`, jiraRunPrepSchema),
  });

/** Whether a Bitbucket access token is saved (Settings → Bitbucket). */
export const useBitbucket = (): UseQueryResult<BitbucketStatus> =>
  useQuery({
    queryKey: queryKeys.bitbucket,
    queryFn: ({ signal }) => request("/api/bitbucket", bitbucketStatusSchema, { signal }),
  });

export const useSaveBitbucketToken = (): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => requestVoid("/api/bitbucket", { method: "PUT", body: { token } }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.bitbucket }),
  });
};

export const useForgetBitbucket = (): UseMutationResult<void, Error, void> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => requestVoid("/api/bitbucket", { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.bitbucket }),
  });
};

/** A project's per-environment app credentials (labels only; secrets never leave the server). */
export const useProjectCredentials = (projectId: string): UseQueryResult<ProjectCredentialDto[]> =>
  useQuery({
    queryKey: queryKeys.projectCredentials(projectId),
    queryFn: ({ signal }) =>
      request(
        `/api/projects/${encodeURIComponent(projectId)}/credentials`,
        z.array(projectCredentialSchema),
        {
          signal,
        },
      ),
  });

export const useAddCredential = (
  projectId: string,
): UseMutationResult<ProjectCredentialDto, Error, AddCredential> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: AddCredential) =>
      request(`/api/projects/${encodeURIComponent(projectId)}/credentials`, projectCredentialSchema, {
        method: "POST",
        body,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projectCredentials(projectId) }),
  });
};

export const useRemoveCredential = (projectId: string): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (credId: string) =>
      requestVoid(
        `/api/projects/${encodeURIComponent(projectId)}/credentials/${encodeURIComponent(credId)}`,
        {
          method: "DELETE",
        },
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projectCredentials(projectId) }),
  });
};

/** Clears a login credential's recipe; an agent proposes a new one on a later run. */
export const useClearLoginRecipe = (
  projectId: string,
): UseMutationResult<ProjectCredentialDto, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (credId: string) =>
      request(
        `/api/projects/${encodeURIComponent(projectId)}/credentials/${encodeURIComponent(credId)}/login`,
        projectCredentialSchema,
        { method: "DELETE" },
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projectCredentials(projectId) }),
  });
};

export const useApiDocs = (): UseQueryResult<SavedApiDocs[]> =>
  useQuery({
    queryKey: queryKeys.apiDocs,
    queryFn: ({ signal }) => request("/api/api-docs", z.array(savedApiDocsSchema), { signal }),
  });

export const useForgetApiDocs = (): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (provider: string) =>
      requestVoid(`/api/api-docs/${encodeURIComponent(provider)}`, { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.apiDocs }),
  });
};

export const useDeleteProject = (): UseMutationResult<void, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => requestVoid(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.projects });
      void client.invalidateQueries({ queryKey: queryKeys.runs() });
    },
  });
};

export const useSaveSettings = (): UseMutationResult<AppSettings, Error, AppSettings> => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (settings: AppSettings) =>
      request("/api/settings", appSettingsSchema, { method: "PUT", body: settings }),
    onSuccess: (saved) => client.setQueryData(queryKeys.settings, saved),
  });
};

/** Runs that need you right now (approval or reply), newest first. */
export const needsYou = (runs: readonly RunSummary[]): RunSummary[] =>
  runs.filter((run) => RUN_STATUS[run.status].needsYou);
