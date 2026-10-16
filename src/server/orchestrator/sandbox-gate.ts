import type { Run } from "../domain/run/run.js";

/** Asks the user whether the run uses Claude Code's sandbox, before triage. Resolves once they answer. */
export interface SandboxGate {
  ask(run: Run, signal: AbortSignal): Promise<void>;
}

/** For entry points without a chat (CLI): their requests fix the sandbox up front and never ask. */
export const noSandboxQuestion: SandboxGate = {
  ask: (run) =>
    run.request.askSandbox
      ? Promise.reject(
          new Error("This entry point can't ask the sandbox question; set the sandbox up front."),
        )
      : Promise.resolve(),
};
