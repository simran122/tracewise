import type { RunMode } from "../../shared/constants.js";
import type { ProjectDto } from "../../shared/schemas/project.js";
import type { AppSettings } from "../../shared/schemas/settings.js";
import type { ApprovalSnapshot, DecisionChannel } from "../domain/approval/approval.js";
import type { RunRequest } from "../domain/run/run-request.js";
import type { Run } from "../domain/run/run.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { ApprovalDecider } from "../permissions/approval-broker.js";
import type { ProjectStore, RunStore, SettingsStore } from "../persistence/stores.js";
import type { StopHow } from "../../shared/schemas/lead.js";
import type { Command } from "./command-bus.js";
import type { RcaRevisions } from "./rca-revisions.js";
import type { ProjectRemover } from "./project-remover.js";
import type { RunManager } from "./run-manager.js";
import type { SandboxChoiceBroker } from "./sandbox-choice.js";
import type { SourceCheckBroker } from "./source-check.js";
import type { SourceCheckAction } from "../../shared/schemas/source-health.js";
import type { SandboxChoiceChannel } from "../domain/run/run-events.js";
import type {
  JiraActionExecutor,
  JiraSendResult,
  JiraSendTrigger,
} from "../jira-actions/jira-action-executor.js";

export class StartRunCommand implements Command<Run> {
  readonly name = "run.start";

  constructor(
    private readonly runs: RunManager,
    private readonly request: RunRequest,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return {
      project: this.request.project.id,
      environment: this.request.environment,
      mode: this.request.mode,
      model: this.request.model,
      sandbox: this.request.sandbox,
      trigger: this.request.trigger.kind,
    };
  }

  execute(): Run {
    return this.runs.start(this.request);
  }
}

export class StopRunCommand implements Command<void> {
  readonly name = "run.stop";

  constructor(
    private readonly runs: RunManager,
    private readonly runId: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId };
  }

  execute(): void {
    this.runs.stop(this.runId);
  }
}

export class DeleteRunCommand implements Command<void> {
  readonly name = "run.delete";

  constructor(
    private readonly runs: RunManager,
    private readonly store: RunStore,
    private readonly runId: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId };
  }

  execute(): void {
    if (this.runs.isActive(this.runId)) throw new ValidationError("Stop the run before deleting it.");
    if (!this.store.delete(this.runId)) throw new NotFoundError(`No run ${this.runId}`);
  }
}

export class DeleteProjectCommand implements Command<void> {
  readonly name = "project.delete";

  constructor(
    private readonly remover: ProjectRemover,
    private readonly projectId: string,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { projectId: this.projectId };
  }

  async execute(): Promise<void> {
    if (!(await this.remover.remove(this.projectId))) throw new NotFoundError(`No project ${this.projectId}`);
  }
}

export class DecideApprovalCommand implements Command<ApprovalSnapshot> {
  readonly name = "approval.decide";

  constructor(
    private readonly approvals: ApprovalDecider,
    private readonly approvalId: string,
    private readonly approve: boolean,
    private readonly via: DecisionChannel,
    private readonly note: string | null,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { approvalId: this.approvalId, approve: this.approve, via: this.via, note: this.note };
  }

  execute(): ApprovalSnapshot {
    return this.approvals.decide(this.approvalId, this.approve, this.via, this.note);
  }
}

export class SaveProjectCommand implements Command<void> {
  readonly name = "project.save";

  constructor(
    private readonly projects: ProjectStore,
    private readonly project: ProjectDto,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { projectId: this.project.id, repos: this.project.repos.map((repo) => repo.id) };
  }

  execute(): void {
    this.projects.save(this.project);
  }
}

export class SaveSettingsCommand implements Command<void> {
  readonly name = "settings.save";

  constructor(
    private readonly store: SettingsStore,
    private readonly settings: AppSettings,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { ...this.settings };
  }

  execute(): void {
    this.store.save(this.settings);
  }
}

/** You → the run's Lead (Conversation tab). */
export class SendChatMessageCommand implements Command<string> {
  readonly name = "run.message";

  constructor(
    private readonly runId: string,
    private readonly text: string,
    private readonly send: () => Promise<string>,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId, preview: this.text.slice(0, 200) };
  }

  execute(): Promise<string> {
    return this.send();
  }
}

/** "Fix it" / `/fix`: apply the RCA's proposed change in each repo (PLAN §10d). */
export class FixRunCommand implements Command<void> {
  readonly name = "run.fix";

  constructor(
    private readonly runId: string,
    private readonly start: () => void,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId };
  }

  execute(): void {
    this.start();
  }
}

/** `/mode manual|auto`: how the run's next permission prompts are answered (PLAN §9.6). */
export class ChangeModeCommand implements Command<void> {
  readonly name = "run.mode";

  constructor(
    private readonly runId: string,
    private readonly mode: RunMode,
    private readonly change: () => void,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId, mode: this.mode };
  }

  execute(): void {
    this.change();
  }
}

/** Your answer to "Run with Claude Code's sandbox?". */
export class ChooseSandboxCommand implements Command<void> {
  readonly name = "run.sandbox";

  constructor(
    private readonly broker: SandboxChoiceBroker,
    private readonly runId: string,
    private readonly enabled: boolean,
    private readonly via: SandboxChoiceChannel,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId, enabled: this.enabled, via: this.via };
  }

  execute(): void {
    this.broker.choose(this.runId, this.enabled, this.via);
  }
}

/** Your answer to "Can't reach: …" before triage: Retry or Continue without. */
export class AnswerSourceCheckCommand implements Command<void> {
  readonly name = "run.sources";

  constructor(
    private readonly broker: Pick<SourceCheckBroker, "answer">,
    private readonly runId: string,
    private readonly action: SourceCheckAction,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId, action: this.action };
  }

  execute(): Promise<void> {
    return this.broker.answer(this.runId, this.action);
  }
}

/** Sends one approved Jira draft (PLAN §9.3): on your Approve, or your Send again after a failure. */
export class ExecuteJiraActionCommand implements Command<JiraSendResult> {
  readonly name = "jira.execute";

  constructor(
    private readonly executor: Pick<JiraActionExecutor, "send">,
    private readonly approvalId: string,
    private readonly trigger: JiraSendTrigger,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { approvalId: this.approvalId, trigger: this.trigger };
  }

  execute(): Promise<JiraSendResult> {
    return this.executor.send(this.approvalId, this.trigger);
  }
}

/** "Draft to Jira" on a run's RCA: a comment draft that waits for your Approve. */
export class DraftJiraCommentCommand implements Command<ApprovalSnapshot> {
  readonly name = "jira.draft";

  constructor(
    private readonly runId: string,
    private readonly ticketKey: string,
    private readonly draft: () => Promise<ApprovalSnapshot>,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId, ticketKey: this.ticketKey };
  }

  execute(): Promise<ApprovalSnapshot> {
    return this.draft();
  }
}

/** "Report now" / "Stop" on one agent of a live run: you, or the Lead on your request (PLAN §8a-bis). */
export class StopAgentCommand implements Command<void> {
  readonly name = "run.agent.stop";

  constructor(
    private readonly runId: string,
    private readonly repoId: string,
    private readonly how: StopHow,
    /** Who asked: you (the activity row, `/stop <repo>`), or the Lead acting on your chat message. */
    private readonly by: "you" | "lead",
    private readonly stop: () => void,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { runId: this.runId, repoId: this.repoId, how: this.how, by: this.by };
  }

  execute(): void {
    this.stop();
  }
}

/** Your Approve on the Lead's RCA revision: it replaces the stored RCA (no versions are kept). */
export class RcaReviseCommand implements Command<ApprovalSnapshot> {
  readonly name = "rca.revise";

  constructor(
    private readonly revisions: Pick<RcaRevisions, "apply">,
    private readonly approvalId: string,
    private readonly via: DecisionChannel,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return { approvalId: this.approvalId, via: this.via };
  }

  execute(): ApprovalSnapshot {
    return this.revisions.apply(this.approvalId, this.via);
  }
}
