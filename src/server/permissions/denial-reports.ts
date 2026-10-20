import type { EventPublisher } from "../core/event-bus.js";
import type { Clock } from "../core/system.js";
import { type EventSource, PermissionDenied, type RunEvent } from "../domain/run/run-events.js";

/** Which denials were already shown, so a session's end doesn't show them again. */
export interface ReportedDenials {
  /** True, once, when the gate already reported this tool call's denial; it's forgotten after. */
  take(toolUseId: string): boolean;
}

export interface DeniedCall {
  readonly runId: string;
  readonly source: EventSource;
  readonly toolName: string;
  readonly toolUseId: string | null;
}

/**
 * Permission denials in the chat where they happened (run 97dbc07c showed one at seq 161, the session's end, for a
 * call denied at seq 87): the permission gate reports each denial when it decides it, and a session's end
 * (`permission_denials` in the CLI's result) adds only those the gate never saw, such as Claude Code's own deny rules.
 */
export class DenialReports implements ReportedDenials {
  private readonly reported = new Set<string>();

  constructor(
    private readonly events: EventPublisher<RunEvent>,
    private readonly clock: Clock,
  ) {}

  /** A call without a tool-use id can't be matched later: the session's end reports it. */
  report(call: DeniedCall): void {
    if (call.toolUseId === null) return;
    this.reported.add(call.toolUseId);
    this.events.publish(
      new PermissionDenied(call.runId, this.clock.now(), call.source, call.toolName, call.toolUseId),
    );
  }

  take(toolUseId: string): boolean {
    return this.reported.delete(toolUseId);
  }
}

/** Nothing reported before a session's end (no permission gate: the CLI, tests). */
export const NONE_REPORTED: ReportedDenials = { take: () => false };
