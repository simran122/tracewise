import type { Command } from "../application/command-bus.js";
import type { JiraOAuthCallbackQuery } from "../../shared/schemas/jira.js";
import type { AtlassianConnection } from "./atlassian-connection.js";

/** Settings → Jira → Connect: opens Atlassian's consent page. Audited that it started, never a token or state. */
export class ConnectAtlassianCommand implements Command<void> {
  readonly name = "jira.connect";
  readonly audit: Readonly<Record<string, unknown>> = { started: true };

  constructor(private readonly connection: AtlassianConnection) {}

  execute(): Promise<void> {
    return this.connection.connect();
  }
}

/** The browser came back from consent. Audited as connected or refused, never with the code or the tokens. */
export class CompleteAtlassianLoginCommand implements Command<void> {
  readonly name = "jira.authorize";

  constructor(
    private readonly connection: AtlassianConnection,
    private readonly query: JiraOAuthCallbackQuery,
  ) {}

  get audit(): Readonly<Record<string, unknown>> {
    return this.query.error ? { refused: true } : { connected: true };
  }

  execute(): Promise<void> {
    return this.connection.complete(this.query);
  }
}

/** Disconnect: every Atlassian Keychain item is deleted. */
export class DisconnectAtlassianCommand implements Command<void> {
  readonly name = "jira.disconnect";
  readonly audit: Readonly<Record<string, unknown>> = {};

  constructor(private readonly connection: AtlassianConnection) {}

  execute(): Promise<void> {
    return this.connection.disconnect();
  }
}
