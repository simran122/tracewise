import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type {
  ApprovalDto,
  DecisionRequest,
  HealthNotice,
  JiraRunPrep,
  PermissionPrompt,
  RunDetail,
  RunListQuery,
  RunSummary,
  FixPreview,
  StartRunRequest,
} from "../../shared/schemas/api.js";
import type { StoredRunEvent } from "../../shared/schemas/events.js";
import type { ProjectDto } from "../../shared/schemas/project.js";
import type { AppSettings } from "../../shared/schemas/settings.js";
import {
  ConflictError,
  JiraActionFailedError,
  NotFoundError,
  ValidationError,
  errorMessage,
} from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { DecisionChannel } from "../domain/approval/approval.js";
import type { RunMode } from "../../shared/constants.js";
import { RunRequestBuilder } from "../domain/run/run-request.js";
import type { Run } from "../domain/run/run.js";
import { fixTargets } from "../orchestrator/fix-orchestrator.js";
import type { PermissionGate, PromptToolDecision } from "../permissions/permission-gate.js";
import type { PermissionSessionRegistry } from "../permissions/permission-sessions.js";
import type { ApprovalDecider } from "../permissions/approval-broker.js";
import type { JiraDraftRequest } from "../../shared/schemas/jira-actions.js";
import { isJiraActionKind } from "../../shared/schemas/jira-actions.js";
import type { RcaReport } from "../../shared/schemas/rca.js";
import type { ApprovalKind } from "../domain/approval/approval.js";
import type { JiraActionExecutor, JiraSendTrigger } from "../jira-actions/jira-action-executor.js";
import type { JiraDrafts } from "../jira-actions/jira-drafts.js";
import { requireOwnTicket } from "../integrations/jira-ownership.js";
import type {
  HealthNoticeStore,
  ProjectStore,
  RunEventLog,
  RunStore,
  SettingsStore,
  SqliteApprovalStore,
  StoredEventListener,
} from "../persistence/stores.js";
import type { Actor, CommandBus } from "./command-bus.js";
import type { LeadChannel } from "./lead-channel.js";
import type { AgentControl } from "./agent-control.js";
import type { RcaRevisions } from "./rca-revisions.js";
import type { StopHow } from "../../shared/schemas/lead.js";
import { rcaRevisionSchema } from "../../shared/schemas/rca.js";
import {
  DecideApprovalCommand,
  DraftJiraCommentCommand,
  ExecuteJiraActionCommand,
  DeleteProjectCommand,
  DeleteRunCommand,
  SaveProjectCommand,
  SaveSettingsCommand,
  SendChatMessageCommand,
  ChangeModeCommand,
  FixRunCommand,
  AnswerSourceCheckCommand,
  ChooseSandboxCommand,
  RcaReviseCommand,
  StartRunCommand,
  StopRunCommand,
} from "./commands.js";
import type { RunManager } from "./run-manager.js";
import type { SandboxChoiceBroker } from "./sandbox-choice.js";
import type { SourceCheckBroker } from "./source-check.js";
import type { SourceCheckAction } from "../../shared/schemas/source-health.js";
import type { RepoStatus } from "../fix/repo-changes.js";
import type { MarkdownRcaRenderer } from "../reporting/markdown-rca-renderer.js";
import type { JiraGateway } from "../integrations/jira-gateway.js";
import type {
  JiraConnection,
  JiraOAuthCallbackQuery,
  JiraTicket,
  JiraTicketSummary,
} from "../../shared/schemas/jira.js";
import type { AtlassianConnection, JiraConnectionListener } from "../integrations/atlassian-connection.js";
import {
  CompleteAtlassianLoginCommand,
  ConnectAtlassianCommand,
  DisconnectAtlassianCommand,
} from "../integrations/atlassian-commands.js";
import type { BitbucketCredentialService } from "../integrations/bitbucket-credential.js";
import type { BitbucketStatus } from "../../shared/schemas/bitbucket.js";
import {
  SaveBitbucketTokenCommand,
  RemoveBitbucketTokenCommand,
} from "../integrations/bitbucket-commands.js";
import type { ProjectCredentialService } from "./project-credentials.js";
import type { AddCredential, ProjectCredentialDto } from "../../shared/schemas/credential.js";
import {
  AddCredentialCommand,
  ClearLoginRecipeCommand,
  RemoveCredentialCommand,
} from "./credential-commands.js";
import type { ClaudeAuthMonitor } from "../claude/claude-auth.js";
import type { LeadSessions } from "./lead-sessions.js";
import type { RunTitleWriter } from "./run-titles.js";
import { SELF_ENVIRONMENT, SELF_PROJECT_ID, type SelfHealPlanner } from "./self-heal.js";
import type { ProjectRemover } from "./project-remover.js";
import type { ServiceController } from "../ops/service-control.js";

export interface FacadeDeps {
  readonly commands: CommandBus;
  readonly runs: RunManager;
  readonly runStore: RunStore;
  readonly projects: ProjectStore;
  /** Your decisions, routed by kind: tool calls to the broker, Jira drafts to the store (PLAN §9.3). */
  readonly approvals: ApprovalDecider;
  readonly approvalStore: SqliteApprovalStore;
  readonly events: RunEventLog;
  readonly gate: PermissionGate;
  readonly sessions: PermissionSessionRegistry;
  readonly lead: LeadChannel;
  /** The Lead's RCA corrections from chat, waiting for your Approve (PLAN §8a-bis). */
  readonly rcaRevisions: Pick<RcaRevisions, "propose" | "apply">;
  /** "Report now" / "Stop" on one agent of a live run. */
  readonly agents: Pick<AgentControl, "stop">;
  readonly settings: SettingsStore;
  readonly sandboxChoices: SandboxChoiceBroker;
  /** "Can't reach: …" before triage (Retry / Continue without). */
  readonly sourceChecks: Pick<SourceCheckBroker, "answer">;
  /** Where each repo stands before Fix it edits it (read-only git). */
  readonly repoStatus: RepoStatus;
  readonly markdown: MarkdownRcaRenderer;
  /** Reads your Jira ("My work", start-from-ticket): your own Atlassian login, else the Claude proxy; never writes. */
  readonly jira: JiraGateway;
  /** Tracewise's own read-only Atlassian login (Settings → Jira). */
  readonly atlassian: AtlassianConnection;
  /** Approve-only Jira writes (PLAN §9.3): drafts, the executor, and the direct read gateway for ownership. */
  readonly jiraWrites: {
    readonly drafts: Pick<JiraDrafts, "draft">;
    readonly executor: Pick<JiraActionExecutor, "send">;
    /** Tracewise's own login only: a draft's ownership check never goes through a model. */
    readonly direct: JiraGateway;
    readonly renderComment: (report: RcaReport) => string;
  };
  /** Your Bitbucket access token (Keychain). */
  readonly bitbucketCredentials: BitbucketCredentialService;
  /** Per-project, per-environment app credentials an agent may use during a run. */
  readonly projectCredentials: ProjectCredentialService;
  /** Checked before anything starts a Claude session, so a signed-out CLI is reported instead of failing a run. */
  readonly claude: Pick<ClaudeAuthMonitor, "require">;
  /** A short title for each new run, written in the background. */
  readonly titles: Pick<RunTitleWriter, "write">;
  /** Finished runs' Leads kept open between your messages; closed before Fix it starts. */
  readonly leadSessions: Pick<LeadSessions, "close">;
  /** Operational notices for the user (e.g. a crash), shown until dismissed. */
  readonly healthNotices: HealthNoticeStore;
  /** Prepares a self-heal run against Tracewise's own repo. */
  readonly selfHeal: SelfHealPlanner;
  /** Deletes a project with its runs, data sources, credentials and KMS state. */
  readonly projectRemover: ProjectRemover;
  /** Rebuilds and restarts the service (to load a self-heal fix), after your explicit confirmation. */
  readonly service: ServiceController;
  readonly logger: Logger;
}

/** The problem text a run starts from when you debug a Jira ticket: title, status, link, description and comments. */
const composeTicketProblem = (ticket: JiraTicket): string => {
  const lines = [`[${ticket.key}] ${ticket.summary}`.trim()];
  const meta = [ticket.status, ticket.url].filter((part): part is string => Boolean(part)).join(" · ");
  if (meta) lines.push(meta);
  if (ticket.description.trim()) lines.push("", ticket.description.trim());
  if (ticket.comments.length > 0) {
    lines.push("", "Comments:");
    for (const comment of ticket.comments) {
      const who = [comment.author, comment.createdAt].filter(Boolean).join(", ");
      lines.push(`- ${who ? `${who}: ` : ""}${comment.body}`.trim());
    }
  }
  if (ticket.attachmentNames.length > 0) lines.push("", `Attachments: ${ticket.attachmentNames.join(", ")}`);
  return lines.join("\n").slice(0, 20_000);
};

const DECISION_CHANNEL: Readonly<Record<Actor, DecisionChannel>> = {
  dashboard: "dashboard",
  slack: "slack",
  cli: "dashboard",
  system: "system",
};

/** Facade: the one API the HTTP routes (and later the Slack bot) talk to. */
export class DebugAgentFacade {
  constructor(private readonly deps: FacadeDeps) {}

  listProjects(): ProjectDto[] {
    return this.deps.projects.list();
  }

  /** Your open Jira tickets, newest first; optionally scoped to one project key. Used by the "My work" page. */
  jiraMyWork(projectKey?: string): Promise<JiraTicketSummary[]> {
    return this.deps.jira.myTickets(projectKey);
  }

  /**
   * "Debug this" on a Jira ticket: fetch it, enforce it's assigned to you (G6), resolve the Tracewise project by
   * its Jira key, and compose the problem text — so the New run dialog opens pre-filled. No run starts here.
   */
  async jiraPrepareRun(key: string): Promise<JiraRunPrep> {
    const ticket = await requireOwnTicket(this.deps.jira, key);
    const project = this.deps.projects
      .list()
      .find((candidate) => candidate.jiraProjectKey === ticket.project);
    if (!project) {
      throw new ConflictError(
        `No Tracewise project is linked to Jira project ${ticket.project}. Add "${ticket.project}" as a project's Jira key.`,
      );
    }
    return { projectId: project.id, ticketKey: ticket.key, problem: composeTicketProblem(ticket) };
  }

  // -------------------------------------------------------------------- jira login

  jiraConnection(): Promise<JiraConnection> {
    return this.deps.atlassian.status();
  }

  subscribeJiraConnection(listener: JiraConnectionListener): () => void {
    return this.deps.atlassian.subscribe(listener);
  }

  async connectJira(actor: Actor): Promise<void> {
    await this.deps.commands.execute(new ConnectAtlassianCommand(this.deps.atlassian), actor);
  }

  /** Atlassian's redirect back; the `state` (not a cookie) ties it to the flow you started. */
  async completeJiraLogin(query: JiraOAuthCallbackQuery): Promise<void> {
    await this.deps.commands.execute(
      new CompleteAtlassianLoginCommand(this.deps.atlassian, query),
      "dashboard",
    );
  }

  async disconnectJira(actor: Actor): Promise<void> {
    await this.deps.commands.execute(new DisconnectAtlassianCommand(this.deps.atlassian), actor);
  }

  // -------------------------------------------------------------------- bitbucket

  bitbucketStatus(): Promise<BitbucketStatus> {
    return this.deps.bitbucketCredentials.status();
  }

  async saveBitbucketToken(token: string, actor: Actor): Promise<void> {
    await this.deps.commands.execute(
      new SaveBitbucketTokenCommand(this.deps.bitbucketCredentials, token),
      actor,
    );
  }

  async removeBitbucketToken(actor: Actor): Promise<void> {
    await this.deps.commands.execute(new RemoveBitbucketTokenCommand(this.deps.bitbucketCredentials), actor);
  }

  // -------------------------------------------------------------------- app credentials

  listCredentials(projectId: string): ProjectCredentialDto[] {
    if (!this.deps.projects.get(projectId)) throw new NotFoundError(`No project ${projectId}`);
    return this.deps.projectCredentials.list(projectId);
  }

  async addCredential(
    projectId: string,
    request: AddCredential,
    actor: Actor,
  ): Promise<ProjectCredentialDto> {
    if (!this.deps.projects.get(projectId)) throw new NotFoundError(`No project ${projectId}`);
    return this.deps.commands.execute(
      new AddCredentialCommand(this.deps.projectCredentials, projectId, request),
      actor,
    );
  }

  async removeCredential(projectId: string, id: string, actor: Actor): Promise<void> {
    await this.deps.commands.execute(
      new RemoveCredentialCommand(this.deps.projectCredentials, projectId, id),
      actor,
    );
  }

  clearLoginRecipe(projectId: string, id: string, actor: Actor): Promise<ProjectCredentialDto> {
    return this.deps.commands.execute(
      new ClearLoginRecipeCommand(this.deps.projectCredentials, projectId, id),
      actor,
    );
  }

  async createProject(project: ProjectDto, actor: Actor): Promise<void> {
    if (this.deps.projects.get(project.id)) {
      throw new ConflictError(`A project with id "${project.id}" already exists. Choose a different name.`);
    }
    await this.saveProject(project, actor);
  }

  async saveProject(project: ProjectDto, actor: Actor): Promise<void> {
    const problems = await Promise.all(
      project.repos.map(async (repo, index): Promise<readonly [string, string] | null> => {
        const field = `repos.${index}.localPath`;
        if (!isAbsolute(repo.localPath)) return [field, "Use an absolute path."];
        const info = await stat(repo.localPath).catch(() => null);
        return info?.isDirectory() ? null : [field, "No folder at this path on this Mac."];
      }),
    );
    const fields = Object.fromEntries(problems.filter((problem) => problem !== null));
    if (Object.keys(fields).length > 0) throw new ValidationError("Check the repo paths.", { fields });
    await this.deps.commands.execute(new SaveProjectCommand(this.deps.projects, project), actor);
  }

  async deleteProject(projectId: string, actor: Actor): Promise<void> {
    await this.deps.commands.execute(new DeleteProjectCommand(this.deps.projectRemover, projectId), actor);
  }

  async startRun(input: StartRunRequest, actor: Actor): Promise<RunSummary> {
    const project = this.deps.projects.get(input.projectId);
    if (!project) throw new NotFoundError(`No project ${input.projectId}`);
    await this.deps.claude.require();
    const defaults = this.deps.settings.get();
    const builder = new RunRequestBuilder()
      .forProject(project)
      .inEnvironment(input.environment)
      .withProblem(input.problem)
      .triggeredBy(
        input.triggerKind
          ? {
              kind: input.triggerKind,
              ...(input.triggerReference ? { reference: input.triggerReference } : {}),
            }
          : { kind: actor === "slack" ? "slack" : "dashboard" },
      )
      .usingModel(input.model ?? defaults.defaultModel)
      .withSandbox(input.sandbox ?? defaults.sandboxByDefault)
      .inMode(input.mode ?? defaults.defaultMode)
      .withEffort(defaults.effort);
    // No answer up front: the Lead asks in the run's chat before triage (PLAN §14).
    if (input.sandbox === undefined) builder.askingForSandbox();
    if (input.pinnedSpecialist) builder.pinSpecialist(input.pinnedSpecialist);
    const run = await this.deps.commands.execute(new StartRunCommand(this.deps.runs, builder.build()), actor);
    void this.deps.titles.write(run.id, input.problem);
    return this.summary(run.id);
  }

  listRuns(query: RunListQuery = {}): RunSummary[] {
    return this.deps.runStore.list(query);
  }

  getRun(runId: string): RunDetail {
    const run = this.deps.runStore.get(runId);
    if (!run) throw new NotFoundError(`No run ${runId}`);
    return run;
  }

  /** The run's RCA as Markdown (same renderer as the CLI), for copying into tickets and docs. */
  rcaMarkdown(runId: string): string {
    const { rca } = this.getRun(runId);
    if (!rca) throw new NotFoundError(`Run ${runId} has no RCA yet`);
    return this.deps.markdown.render(rca);
  }

  async stopRun(runId: string, actor: Actor): Promise<void> {
    await this.deps.commands.execute(new StopRunCommand(this.deps.runs, runId), actor);
  }

  /** Diagnose Tracewise's own last failure: a run against its repo, with its server log as the problem. */
  async startSelfHeal(actor: Actor): Promise<RunSummary> {
    this.deps.selfHeal.ensureProject();
    return this.startRun(
      { projectId: SELF_PROJECT_ID, environment: SELF_ENVIRONMENT, problem: this.deps.selfHeal.problem() },
      actor,
    );
  }

  /** Load a self-heal fix: rebuild and restart the service. You confirm this; a failed build leaves the app up. */
  async restartForSelfHeal(actor: Actor): Promise<void> {
    this.deps.logger.info("Self-heal restart requested", { actor });
    await this.deps.service.rebuildAndRestart();
  }

  async deleteRun(runId: string, actor: Actor): Promise<void> {
    await this.deps.commands.execute(new DeleteRunCommand(this.deps.runs, this.deps.runStore, runId), actor);
    this.deps.leadSessions.close(runId);
    this.deps.events.forget(runId);
  }

  healthNotices(): HealthNotice[] {
    return this.deps.healthNotices.active();
  }

  dismissHealthNotice(id: number): void {
    this.deps.healthNotices.dismiss(id);
  }

  listApprovals(status?: ApprovalDto["status"], kinds?: readonly ApprovalKind[]): ApprovalDto[] {
    return this.deps.approvalStore.list({
      ...(status === undefined ? {} : { status }),
      ...(kinds === undefined ? {} : { kinds }),
    });
  }

  async decideApproval(approvalId: string, decision: DecisionRequest, actor: Actor): Promise<ApprovalDto> {
    // Your Approve on the Lead's RCA revision replaces the stored RCA: its own audited command.
    if (decision.approve && this.approval(approvalId).kind === "rcaRevision") {
      await this.deps.commands.execute(
        new RcaReviseCommand(this.deps.rcaRevisions, approvalId, DECISION_CHANNEL[actor]),
        actor,
      );
      return this.approval(approvalId);
    }
    await this.deps.commands.execute(
      new DecideApprovalCommand(
        this.deps.approvals,
        approvalId,
        decision.approve,
        DECISION_CHANNEL[actor],
        decision.note ?? null,
      ),
      actor,
    );
    const decided = this.approval(approvalId);
    // Your Approve on a Jira draft is what sends it; Deny sends nothing.
    if (isJiraActionKind(decided.kind) && decided.status === "approved") {
      return this.sendJira(approvalId, "approve", actor);
    }
    return decided;
  }

  /** Send again on a Jira update that failed: your explicit click, audited; never automatic. */
  sendJiraAgain(approvalId: string, actor: Actor): Promise<ApprovalDto> {
    return this.sendJira(approvalId, "sendAgain", actor);
  }

  /**
   * "Draft to Jira" on a run's RCA: a comment draft for the run's own ticket (Jira-triggered) or the key you give.
   * The ticket must be assigned to you. Nothing is written until you approve the draft.
   */
  async draftJiraComment(runId: string, request: JiraDraftRequest, actor: Actor): Promise<ApprovalDto> {
    const run = this.getRun(runId);
    if (!run.rca) throw new ValidationError("This run has no RCA yet.");
    const { rca } = run;
    const key = run.trigger === "jira" && run.triggerReference ? run.triggerReference : request.ticketKey;
    if (!key) throw new ValidationError("Enter the Jira key to post to", { field: "ticketKey" });
    const { jiraWrites } = this.deps;
    if (!(await this.deps.atlassian.isConnected()))
      throw new ValidationError("Connect Jira in Settings → Jira first", { field: "ticketKey" });
    const snapshot = await this.deps.commands.execute(
      new DraftJiraCommentCommand(runId, key, async () => {
        const ticket = await requireOwnTicket(jiraWrites.direct, key);
        return jiraWrites.drafts.draft({
          runId,
          purpose: "manual",
          reason: `Post the RCA as a comment on ${ticket.key}.`,
          draft: {
            kind: "jiraComment",
            payload: { issueKey: ticket.key, body: jiraWrites.renderComment(rca) },
          },
        });
      }),
      actor,
    );
    return this.approval(snapshot.id);
  }

  /** Runs the audited send; a failed write is on the approval (reason + Send again), so it's answered, not thrown. */
  private async sendJira(approvalId: string, trigger: JiraSendTrigger, actor: Actor): Promise<ApprovalDto> {
    try {
      await this.deps.commands.execute(
        new ExecuteJiraActionCommand(this.deps.jiraWrites.executor, approvalId, trigger),
        actor,
      );
    } catch (error: unknown) {
      if (!(error instanceof JiraActionFailedError)) throw error;
    }
    return this.approval(approvalId);
  }

  private approval(approvalId: string): ApprovalDto {
    const approval = this.deps.approvalStore.get(approvalId);
    if (!approval) throw new NotFoundError(`No approval ${approvalId}`);
    return approval;
  }

  eventsSince(runId: string, afterSeq: number): StoredRunEvent[] {
    this.getRun(runId);
    return this.deps.events.since(runId, afterSeq);
  }

  subscribeEvents(listener: StoredEventListener): () => void {
    return this.deps.events.subscribe(listener);
  }

  /** Called by the approval bridge for every permission prompt. Unknown tokens are denied, never trusted. */
  async permissionPrompt(sessionToken: string, prompt: PermissionPrompt): Promise<PromptToolDecision> {
    const context = this.deps.sessions.resolve(sessionToken);
    if (!context) return { behavior: "deny", message: "Unknown session: permission denied." };
    return this.deps.gate.decide({
      ...context,
      toolName: prompt.toolName,
      input: prompt.input,
      toolUseId: prompt.toolUseId,
    });
  }

  getSettings(): AppSettings {
    return this.deps.settings.get();
  }

  async saveSettings(settings: AppSettings, actor: Actor): Promise<AppSettings> {
    await this.deps.commands.execute(new SaveSettingsCommand(this.deps.settings, settings), actor);
    return this.deps.settings.get();
  }

  async chooseSandbox(runId: string, enabled: boolean, actor: Actor): Promise<void> {
    await this.deps.commands.execute(
      new ChooseSandboxCommand(
        this.deps.sandboxChoices,
        runId,
        enabled,
        actor === "slack" ? "slack" : "dashboard",
      ),
      actor,
    );
  }

  async answerSourceCheck(runId: string, action: SourceCheckAction, actor: Actor): Promise<void> {
    await this.deps.commands.execute(
      new AnswerSourceCheckCommand(this.deps.sourceChecks, runId, action),
      actor,
    );
  }

  /**
   * What Fix it would do, for its confirmation: the repos it edits and where each stands (branch, uncommitted and
   * unpushed work), read with read-only git. Refused with the reason when Fix it can't run (e.g. inconclusive RCA).
   */
  async fixPreview(runId: string): Promise<FixPreview> {
    const targets = fixTargets(this.restore(runId));
    const repos = await Promise.all(
      targets.map(async (target) => {
        const state = await this.deps.repoStatus.state(target.cwd);
        return state
          ? { repoId: target.repoId, git: true, ...state }
          : { repoId: target.repoId, git: false, branch: null, uncommitted: 0, unpushed: null };
      }),
    );
    return { repos };
  }

  /** "Fix it": the run's specialists apply the RCA's change in their repos; the run is live until they finish. */
  async fixRun(runId: string, actor: Actor): Promise<RunSummary> {
    if (this.deps.runs.activeRun(runId)) throw new ValidationError(`Run ${runId} is still running.`);
    await this.deps.claude.require();
    // The fix resumes the specialists; the Lead you were chatting with stops answering and closes first (your next
    // message reopens it).
    this.deps.lead.stop(runId);
    this.deps.leadSessions.close(runId);
    const run = this.restore(runId);
    fixTargets(run);
    await this.deps.commands.execute(
      new FixRunCommand(runId, () => {
        this.deps.runs.startFix(run);
      }),
      actor,
    );
    return this.summary(runId);
  }

  /** `/mode manual|auto` on a live or finished run (a finished run's follow-up chat uses it too). */
  async changeMode(runId: string, mode: RunMode, actor: Actor): Promise<RunSummary> {
    await this.deps.commands.execute(
      new ChangeModeCommand(runId, mode, () => {
        const run = this.deps.runs.activeRun(runId)?.run ?? this.restore(runId);
        run.changeMode(mode);
        this.deps.runStore.save(run);
        this.deps.sessions.setMode(runId, mode);
      }),
      actor,
    );
    return this.summary(runId);
  }

  /**
   * You → the run's Lead. Returns as soon as the message is taken: the answer streams over the run's events
   * (`leadTurnStarted`, its text, `leadTurnEnded`). Live runs answer from their running Lead; finished runs reopen it.
   */
  async sendMessage(runId: string, text: string, actor: Actor): Promise<void> {
    await this.deps.claude.require();
    const live = this.deps.runs.activeRun(runId);
    const run = live?.run ?? this.restore(runId);
    if (!run.triageSessionId || !run.brief)
      throw new ValidationError("This run has no Lead to talk to: it ended before triage finished.");
    const turn = this.deps.commands.execute(
      new SendChatMessageCommand(runId, text, () =>
        this.deps.lead.fromUser(run, live?.signal ?? new AbortController().signal, text, live !== null),
      ),
      actor,
    );
    // The turn's own events tell the chat how it went; LeadChannel logs failures. Only the chat's session is saved:
    // the run read for this message may be stale by the time it's answered (a /mode, a fix).
    void turn
      .catch(() => undefined)
      .then(() => {
        if (run.chatSessionId) this.deps.runStore.saveChatSession(runId, run.chatSessionId);
      })
      .catch((error: unknown) => {
        this.deps.logger.warn("Couldn't save the chat session", { runId, error: errorMessage(error) });
      });
  }

  /** Stop the Lead's answer to you. Nothing happens when it isn't answering. */
  stopMessage(runId: string): void {
    this.getRun(runId);
    this.deps.lead.stop(runId);
  }

  /** An agent asks its own run's Lead (way A). The session token decides which run and repo it belongs to. */
  async askLead(sessionToken: string, question: string): Promise<string> {
    const context = this.deps.sessions.resolve(sessionToken);
    return context ? this.deps.lead.ask(context, question) : "Unknown session.";
  }

  /**
   * The Lead's `rca_propose_revision` (bridge tool): becomes "Update the RCA with these corrections?" in the chat. Only
   * while the Lead answers one of your messages; what's wrong with it goes back to the Lead as text, so it can fix it.
   */
  proposeRcaRevision(sessionToken: string, input: unknown): string {
    const context = this.deps.sessions.resolve(sessionToken);
    if (context?.source.phase !== "triage") return "Only the run's Lead can propose an RCA revision.";
    if (!this.deps.lead.isAnsweringUser(context.runId))
      return "Propose an RCA revision only when the user asks for it in the chat.";
    const parsed = rcaRevisionSchema.safeParse(input);
    if (!parsed.success)
      return `Not proposed: fix these and call it again.\n${parsed.error.issues
        .map((issue) => `- ${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("\n")}`;
    try {
      this.deps.rcaRevisions.propose(context.runId, parsed.data);
    } catch (error: unknown) {
      return `Not proposed: ${errorMessage(error)}`;
    }
    return 'Proposed. The user sees "Update the RCA with these corrections?" in the chat and decides; tell them what changed in one or two lines. Don\'t propose it again unless they ask for changes.';
  }

  /** "Report now" / "Stop" on one agent of a live run (its activity row, `/stop <repo>`). */
  async stopAgent(runId: string, repoId: string, how: StopHow, actor: Actor): Promise<void> {
    this.getRun(runId);
    await this.deps.agents.stop(runId, repoId, how, "you", actor);
  }

  leadMessages(sessionToken: string): string[] {
    const context = this.deps.sessions.resolve(sessionToken);
    return context ? this.deps.lead.messages(context) : [];
  }

  private restore(runId: string): Run {
    const stored = this.getRun(runId);
    const project = this.deps.projects.get(stored.projectId);
    if (!project) throw new NotFoundError(`Project ${stored.projectId} no longer exists`);
    const run = this.deps.runStore.restore(runId, project);
    if (!run) throw new NotFoundError(`No run ${runId}`);
    return run;
  }

  private summary(runId: string): RunSummary {
    const {
      id,
      projectId,
      environment,
      mode,
      model,
      effort,
      problem,
      status,
      trigger,
      title,
      createdAt,
      updatedAt,
    } = this.getRun(runId);
    return {
      id,
      projectId,
      environment,
      mode,
      model,
      effort,
      problem,
      status,
      trigger,
      title,
      createdAt,
      updatedAt,
    };
  }
}
