import { IllegalStateTransitionError } from "../../core/errors.js";

export type RunStatus =
  | "queued"
  | "awaitingSandboxChoice"
  | "awaitingSourceCheck"
  | "triage"
  | "repoInvestigation"
  | "rcaSynthesis"
  | "fixing"
  | "awaitingApproval"
  | "awaitingUserReply"
  | "pausedForUsageLimit"
  | "succeeded"
  | "failed"
  | "stopped"
  | "timedOut";

/**
 * State pattern. Each state implements only the transitions it allows;
 * everything else throws {@link IllegalStateTransitionError}.
 */
export abstract class RunState {
  abstract readonly status: RunStatus;
  readonly isTerminal: boolean = false;

  requestSandboxChoice(): RunState {
    return this.illegal("ask for the sandbox choice");
  }

  requestSourceCheck(): RunState {
    return this.illegal("ask about unreachable data sources");
  }

  startTriage(): RunState {
    return this.illegal("start triage");
  }

  beginInvestigation(): RunState {
    return this.illegal("begin repo investigation");
  }

  beginSynthesis(): RunState {
    return this.illegal("begin RCA synthesis");
  }

  succeed(): RunState {
    return this.illegal("succeed");
  }

  beginFix(): RunState {
    return this.illegal("start fixing");
  }

  finishFix(): RunState {
    return this.illegal("finish fixing");
  }

  awaitApproval(): RunState {
    return this.illegal("wait for approval");
  }

  awaitUserReply(): RunState {
    return this.illegal("wait for a reply");
  }

  pauseForUsageLimit(): RunState {
    return this.illegal("pause for the usage limit");
  }

  resume(): RunState {
    return this.illegal("resume");
  }

  fail(): RunState {
    return this.illegal("fail");
  }

  stop(): RunState {
    return this.illegal("stop");
  }

  timeOut(): RunState {
    return this.illegal("time out");
  }

  protected illegal(action: string): never {
    throw new IllegalStateTransitionError(this.status, action);
  }
}

/** Any state that can still end abnormally. */
abstract class LiveState extends RunState {
  override fail(): RunState {
    return new FailedState();
  }

  override stop(): RunState {
    return new StoppedState();
  }

  override timeOut(): RunState {
    return new TimedOutState();
  }
}

/** A working phase that can be suspended and later resumed into itself. */
abstract class WorkingState extends LiveState {
  override awaitApproval(): RunState {
    return new AwaitingApprovalState(this);
  }

  override awaitUserReply(): RunState {
    return new AwaitingUserReplyState(this);
  }

  override pauseForUsageLimit(): RunState {
    return new PausedForUsageLimitState(this);
  }
}

/** A suspension that returns to the phase it interrupted. */
abstract class SuspendedState extends LiveState {
  constructor(private readonly interrupted: WorkingState) {
    super();
  }

  override resume(): RunState {
    return this.interrupted;
  }
}

abstract class TerminalState extends RunState {
  override readonly isTerminal: boolean = true;
}

export class QueuedState extends LiveState {
  readonly status = "queued";

  override requestSandboxChoice(): RunState {
    return new AwaitingSandboxChoiceState();
  }

  override requestSourceCheck(): RunState {
    return new AwaitingSourceCheckState();
  }

  override startTriage(): RunState {
    return new TriageState();
  }
}

export class AwaitingSandboxChoiceState extends LiveState {
  readonly status = "awaitingSandboxChoice";

  override requestSourceCheck(): RunState {
    return new AwaitingSourceCheckState();
  }

  override startTriage(): RunState {
    return new TriageState();
  }
}

/** "Can't reach: …": the pre-flight found an unreachable data source and waits for Retry or Continue without. */
export class AwaitingSourceCheckState extends LiveState {
  readonly status = "awaitingSourceCheck";

  override startTriage(): RunState {
    return new TriageState();
  }
}

export class TriageState extends WorkingState {
  readonly status = "triage";

  override beginInvestigation(): RunState {
    return new RepoInvestigationState();
  }
}

export class RepoInvestigationState extends WorkingState {
  readonly status = "repoInvestigation";

  override beginSynthesis(): RunState {
    return new RcaSynthesisState();
  }
}

export class RcaSynthesisState extends WorkingState {
  readonly status = "rcaSynthesis";

  override succeed(): RunState {
    return new SucceededState();
  }
}

export class AwaitingApprovalState extends SuspendedState {
  readonly status = "awaitingApproval";
}

export class AwaitingUserReplyState extends SuspendedState {
  readonly status = "awaitingUserReply";
}

export class PausedForUsageLimitState extends SuspendedState {
  readonly status = "pausedForUsageLimit";
}

export class SucceededState extends TerminalState {
  readonly status = "succeeded";

  /** "Fix it": the RCA's proposed changes are applied in each repo. */
  override beginFix(): RunState {
    return new FixingState();
  }
}

/**
 * Applying the RCA's fix. Approvals suspend it like any working phase. However it ends (done, failed, stopped,
 * timed out) the run goes back to succeeded: the RCA stays valid, and the fix's outcome is in the fix reports.
 */
export class FixingState extends WorkingState {
  readonly status = "fixing";

  override finishFix(): RunState {
    return new SucceededState();
  }

  override fail(): RunState {
    return new SucceededState();
  }

  override stop(): RunState {
    return new SucceededState();
  }

  override timeOut(): RunState {
    return new SucceededState();
  }
}

export class FailedState extends TerminalState {
  readonly status = "failed";
}

export class StoppedState extends TerminalState {
  readonly status = "stopped";
}

export class TimedOutState extends TerminalState {
  readonly status = "timedOut";
}
