import type { EnvironmentKind, RunMode, SpecialistName } from "../../../shared/constants.js";
import { ValidationError } from "../../core/errors.js";
import type { Project } from "../project/project.js";

export type TriggerKind = "cli" | "dashboard" | "jira" | "pipeline" | "slack";

export interface RunTriggerRef {
  readonly kind: TriggerKind;
  /** Jira key, pipeline uuid, Slack permalink, … */
  readonly reference?: string;
}

/** Immutable description of what to investigate. Built only through {@link RunRequestBuilder}. */
export interface RunRequest {
  readonly project: Project;
  readonly environment: EnvironmentKind;
  readonly problem: string;
  readonly trigger: RunTriggerRef;
  readonly model: string;
  readonly sandbox: boolean;
  /** investigate (read-only), approve (each action outside the read-only list asks), autoEdits (repo edits auto-accepted). */
  readonly mode: RunMode;
  /** When set, triage is still run but this specialist investigates the primary repo. */
  readonly pinnedSpecialist?: SpecialistName;
}

const MAX_PROBLEM_LENGTH = 20_000;

/** Builder: validates the combination once so the rest of the system can trust a RunRequest. */
export class RunRequestBuilder {
  private project?: Project;
  private environment?: EnvironmentKind;
  private problem?: string;
  private trigger: RunTriggerRef = { kind: "cli" };
  private model?: string;
  private sandbox = false;
  private mode: RunMode = "approve";
  private pinnedSpecialist?: SpecialistName;

  forProject(project: Project): this {
    this.project = project;
    return this;
  }

  inEnvironment(environment: EnvironmentKind): this {
    this.environment = environment;
    return this;
  }

  withProblem(problem: string): this {
    this.problem = problem.trim();
    return this;
  }

  triggeredBy(trigger: RunTriggerRef): this {
    this.trigger = trigger;
    return this;
  }

  usingModel(model: string): this {
    this.model = model;
    return this;
  }

  withSandbox(enabled: boolean): this {
    this.sandbox = enabled;
    return this;
  }

  inMode(mode: RunMode): this {
    this.mode = mode;
    return this;
  }

  pinSpecialist(specialist: SpecialistName): this {
    this.pinnedSpecialist = specialist;
    return this;
  }

  build(): RunRequest {
    const { project, environment, problem, model } = this;
    if (!project) throw new ValidationError("A run needs a project");
    if (!environment) throw new ValidationError("A run needs an environment");
    project.environment(environment);
    if (!problem) throw new ValidationError("Describe the problem to investigate");
    if (problem.length > MAX_PROBLEM_LENGTH) throw new ValidationError("Problem description is too long");
    if (!model) throw new ValidationError("A run needs a model");
    return {
      project,
      environment,
      problem,
      trigger: this.trigger,
      model,
      sandbox: this.sandbox,
      mode: this.mode,
      ...(this.pinnedSpecialist ? { pinnedSpecialist: this.pinnedSpecialist } : {}),
    };
  }
}
