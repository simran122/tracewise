/** Chat commands typed in the composer (PLAN §14). */
export interface CommandActions {
  readonly stop: () => void;
  readonly approve: () => void;
  readonly deny: (reason: string) => void;
  readonly openRca: () => void;
  readonly status: () => void;
  readonly sandbox: (answer: string) => void;
  readonly mode: (mode: string) => void;
  readonly fix: () => void;
}

export interface ChatCommand {
  readonly name: string;
  /** What follows the name, e.g. `<reason>`; null when the command takes none (picking it runs it right away). */
  readonly argument: string | null;
  readonly help: string;
  readonly run: (actions: CommandActions, argument: string) => void;
}

export const CHAT_COMMANDS: readonly ChatCommand[] = [
  {
    name: "sandbox",
    argument: "on|off",
    help: "Answer the sandbox question",
    run: (a: CommandActions, answer: string): void => {
      a.sandbox(answer);
    },
  },
  {
    name: "mode",
    argument: "manual|auto",
    help: "Ask before actions, or run them without asking",
    run: (a: CommandActions, mode: string): void => {
      a.mode(mode);
    },
  },
  {
    name: "stop",
    argument: null,
    help: "Stop this run",
    run: (a: CommandActions): void => {
      a.stop();
    },
  },
  {
    name: "approve",
    argument: null,
    help: "Approve the latest pending action",
    run: (a: CommandActions): void => {
      a.approve();
    },
  },
  {
    name: "deny",
    argument: "<reason>",
    help: "Deny the latest pending action",
    run: (a: CommandActions, reason: string): void => {
      a.deny(reason);
    },
  },
  {
    name: "fix",
    argument: null,
    help: "Apply the RCA's fix in each repo",
    run: (a: CommandActions): void => {
      a.fix();
    },
  },
  {
    name: "rca",
    argument: null,
    help: "Open the RCA",
    run: (a: CommandActions): void => {
      a.openRca();
    },
  },
  {
    name: "status",
    argument: null,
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

/** Commands for the `/` menu while the command name is being typed (`/`, `/st`); none once a space follows. */
export const slashOptions = (raw: string): readonly ChatCommand[] => {
  const match = /^\/(\S*)$/.exec(raw);
  if (!match) return [];
  const typed = (match[1] ?? "").toLowerCase();
  return CHAT_COMMANDS.filter((command) => command.name.startsWith(typed));
};
