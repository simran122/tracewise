import { errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { AuditLog } from "../persistence/stores.js";

/** Command pattern: every user action is an object with a name, an auditable payload, and `execute`. */
export interface Command<TResult> {
  readonly name: string;
  /** What gets written to the audit log. Never secrets. */
  readonly audit: Readonly<Record<string, unknown>>;
  execute(): TResult | Promise<TResult>;
}

export type Actor = "dashboard" | "slack" | "cli" | "system";

/** Executes commands and records each one (with its outcome) in the audit log. */
export class CommandBus {
  constructor(
    private readonly audit: AuditLog,
    private readonly logger: Logger,
  ) {}

  async execute<TResult>(command: Command<TResult>, actor: Actor): Promise<TResult> {
    try {
      const result = await command.execute();
      this.audit.record({ actor, command: command.name, payload: command.audit, outcome: "ok" });
      return result;
    } catch (error: unknown) {
      this.audit.record({
        actor,
        command: command.name,
        payload: command.audit,
        outcome: `error: ${errorMessage(error)}`,
      });
      this.logger.warn("Command failed", { command: command.name, actor, error: errorMessage(error) });
      throw error;
    }
  }
}
