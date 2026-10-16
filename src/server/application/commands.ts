import type { ProjectDto } from "../../shared/schemas/project.js";
import type { ApprovalSnapshot, DecisionChannel } from "../domain/approval/approval.js";
import type { RunRequest } from "../domain/run/run-request.js";
import type { Run } from "../domain/run/run.js";
import type { ApprovalBroker } from "../permissions/approval-broker.js";
import type { ProjectStore } from "../persistence/stores.js";
import type { Command } from "./command-bus.js";
import type { RunManager } from "./run-manager.js";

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

export class DecideApprovalCommand implements Command<ApprovalSnapshot> {
  readonly name = "approval.decide";

  constructor(
    private readonly approvals: ApprovalBroker,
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
