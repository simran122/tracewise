import type { StopHow } from "../../shared/schemas/lead.js";
import { ValidationError } from "../core/errors.js";
import type { LaneControls } from "../orchestrator/lane-controls.js";
import type { Actor, CommandBus } from "./command-bus.js";
import { StopAgentCommand } from "./commands.js";
import type { ActiveRunLookup } from "./lead-channel.js";

/**
 * Stops one agent of a live run (PLAN §8a-bis, Lead control): "Report now" (`wrapUp`) or "Stop", from its activity
 * row, `/stop <repo>`, or the Lead on your chat message. Always through the audited `StopAgentCommand`; the run and
 * its other agents go on.
 */
export class AgentControl {
  constructor(
    private readonly commands: CommandBus,
    private readonly runs: ActiveRunLookup,
    private readonly lanes: Pick<LaneControls, "stop">,
  ) {}

  async stop(runId: string, repoId: string, how: StopHow, by: "you" | "lead", actor: Actor): Promise<void> {
    await this.commands.execute(
      new StopAgentCommand(runId, repoId, how, by, () => {
        if (!this.runs.activeRun(runId)) throw new ValidationError(`Run ${runId} is not running.`);
        if (!this.lanes.stop(runId, repoId, how))
          throw new ValidationError(`No agent is working in ${repoId} right now.`);
      }),
      actor,
    );
  }
}
