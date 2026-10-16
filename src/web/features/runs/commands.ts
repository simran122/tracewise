/** Chat commands typed in the composer (PLAN §14). */
export interface CommandActions {
  readonly stop: () => void;
  readonly approve: () => void;
  readonly deny: (reason: string) => void;
  readonly openRca: () => void;
  readonly status: () => void;
  readonly sandbox: (answer: string) => void;
}

export interface ChatCommand {
  readonly name: string;
  readonly usage: string;
  readonly help: string;
  readonly run: (actions: CommandActions, argument: string) => void;
}

export const CHAT_COMMANDS: readonly ChatCommand[] = [
  {
    name: "sandbox",
    usage: "/sandbox on|off",
    help: "Answer the sandbox question",
    run: (a: CommandActions, answer: string): void => {
      a.sandbox(answer);
    },
  },
  {
    name: "stop",
    usage: "/stop",
    help: "Stop this run",
    run: (a: CommandActions): void => {
      a.stop();
    },
  },
  {
    name: "approve",
    usage: "/approve",
    help: "Approve the latest pending action",
    run: (a: CommandActions): void => {
      a.approve();
    },
  },
  {
    name: "deny",
    usage: "/deny <reason>",
    help: "Deny the latest pending action",
    run: (a: CommandActions, reason: string): void => {
      a.deny(reason);
    },
  },
  {
    name: "rca",
    usage: "/rca",
    help: "Open the RCA",
    run: (a: CommandActions): void => {
      a.openRca();
    },
  },
  {
    name: "status",
    usage: "/status",
    help: "Show where the run is",
    run: (a: CommandActions): void => {
      a.status();
    },
  },
];

const BY_NAME: ReadonlyMap<string, ChatCommand> = new Map(
  CHAT_COMMANDS.map((command) => [command.name, command]),
);

export type ParsedInput =
  | { readonly kind: "message"; readonly text: string }
  | { readonly kind: "command"; readonly command: ChatCommand; readonly argument: string }
  | { readonly kind: "unknown"; readonly name: string };

export const parseInput = (raw: string): ParsedInput => {
  const text = raw.trim();
  const match = /^\/(\S+)\s*(.*)$/s.exec(text);
  if (!match) return { kind: "message", text };
  const name = (match[1] ?? "").toLowerCase();
  const command = BY_NAME.get(name);
  return command
    ? { kind: "command", command, argument: (match[2] ?? "").trim() }
    : { kind: "unknown", name };
};
