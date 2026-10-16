import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type {
  ApprovalDto,
  DecisionRequest,
  PermissionPrompt,
  RunDetail,
  RunSummary,
  StartRunRequest,
} from "../../shared/schemas/api.js";
import type { StoredRunEvent } from "../../shared/schemas/events.js";
import type { ProjectDto } from "../../shared/schemas/project.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { DecisionChannel } from "../domain/approval/approval.js";
import { RunRequestBuilder } from "../domain/run/run-request.js";
import type { PermissionGate, PromptToolDecision } from "../permissions/permission-gate.js";
import type { PermissionSessionRegistry } from "../permissions/permission-sessions.js";
import type { ApprovalBroker } from "../permissions/approval-broker.js";
import type {
  ProjectStore,
  RunEventLog,
  RunStore,
  SqliteApprovalStore,
  StoredEventListener,
} from "../persistence/stores.js";
import type { Actor, CommandBus } from "./command-bus.js";
import type { LeadChannel } from "./lead-channel.js";
import { DecideApprovalCommand, SaveProjectCommand, StartRunCommand, StopRunCommand } from "./commands.js";
import type { RunManager } from "./run-manager.js";

export interface FacadeDeps {
  readonly commands: CommandBus;
  readonly runs: RunManager;
  readonly runStore: RunStore;
  readonly projects: ProjectStore;
  readonly approvals: ApprovalBroker;
  readonly approvalStore: SqliteApprovalStore;
  readonly events: RunEventLog;
  readonly gate: PermissionGate;
  readonly sessions: PermissionSessionRegistry;
  readonly lead: LeadChannel;
  readonly defaultModel: string;
}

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

  async saveProject(project: ProjectDto, actor: Actor): Promise<void> {
    const problems = await Promise.all(
      project.repos.map(async (repo) => {
        if (!isAbsolute(repo.localPath)) return `${repo.id}: path must be absolute`;
        const info = await stat(repo.localPath).catch(() => null);
        return info?.isDirectory() ? null : `${repo.id}: ${repo.localPath} is not a directory`;
      }),
    );
    const invalid = problems.filter((problem): problem is string => problem !== null);
    if (invalid.length > 0) throw new ValidationError(`Invalid repo paths: ${invalid.join("; ")}`);
    await this.deps.commands.execute(new SaveProjectCommand(this.deps.projects, project), actor);
  }

  async startRun(input: StartRunRequest, actor: Actor): Promise<RunSummary> {
    const project = this.deps.projects.get(input.projectId);
    if (!project) throw new NotFoundError(`No project ${input.projectId}`);
    const builder = new RunRequestBuilder()
      .forProject(project)
      .inEnvironment(input.environment)
      .withProblem(input.problem)
      .triggeredBy({ kind: actor === "slack" ? "slack" : "dashboard" })
      .usingModel(input.model ?? this.deps.defaultModel)
      .withSandbox(input.sandbox)
      .inMode(input.mode);
    if (input.pinnedSpecialist) builder.pinSpecialist(input.pinnedSpecialist);
    const run = await this.deps.commands.execute(new StartRunCommand(this.deps.runs, builder.build()), actor);
    return this.summary(run.id);
  }

  listRuns(projectId?: string): RunSummary[] {
    return this.deps.runStore.list(projectId === undefined ? {} : { projectId });
  }

  getRun(runId: string): RunDetail {
    const run = this.deps.runStore.get(runId);
    if (!run) throw new NotFoundError(`No run ${runId}`);
    return run;
  }

  async stopRun(runId: string, actor: Actor): Promise<void> {
    await this.deps.commands.execute(new StopRunCommand(this.deps.runs, runId), actor);
  }

  listApprovals(status?: ApprovalDto["status"]): ApprovalDto[] {
    return this.deps.approvalStore.list(status === undefined ? {} : { status });
  }

  async decideApproval(approvalId: string, decision: DecisionRequest, actor: Actor): Promise<ApprovalDto> {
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
    const updated = this.deps.approvalStore.list({}).find((approval) => approval.id === approvalId);
    if (!updated) throw new NotFoundError(`No approval ${approvalId}`);
    return updated;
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

  /** An agent asks its own run's Lead (way A). The session token decides which run and repo it belongs to. */
  async askLead(sessionToken: string, question: string): Promise<string> {
    const context = this.deps.sessions.resolve(sessionToken);
    return context ? this.deps.lead.ask(context, question) : "Unknown session.";
  }

  leadMessages(sessionToken: string): string[] {
    const context = this.deps.sessions.resolve(sessionToken);
    return context ? this.deps.lead.messages(context) : [];
  }

  private summary(runId: string): RunSummary {
    const { id, projectId, environment, mode, model, problem, status, title, createdAt, updatedAt } =
      this.getRun(runId);
    return { id, projectId, environment, mode, model, problem, status, title, createdAt, updatedAt };
  }
}
