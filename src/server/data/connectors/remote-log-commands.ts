import {
  LOG_TARGET_REFS,
  type LogTarget,
  type LogTargetType,
  logTargetSchema,
} from "../../../shared/schemas/data-source.js";

declare const built: unique symbol;

/**
 * A shell command Tracewise built itself from a fixed template. Only this module creates them (`fromTemplate` is not
 * exported), and the SSH runner accepts nothing else, so no agent text can reach a server's shell.
 */
export type RemoteCommand = string & { readonly [built]: true };

const fromTemplate = (text: string): RemoteCommand => text as RemoteCommand;

/** POSIX single-quoting: nothing inside is interpreted. Control characters are refused outright. */
/** Any C0 control character or DEL (newlines would start a new shell command). */
const hasControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

export const quote = (value: string): string => {
  if (hasControl(value)) throw new Error("Control characters aren't allowed here.");
  return `'${value.replaceAll("'", `'\\''`)}'`;
};

export const MAX_LINES = 500;
/** With `contains`, this many recent lines are searched before keeping the last `lines` matches. */
const SEARCH_WINDOW = 5000;

export interface LogWindow {
  readonly since?: Date;
  readonly until?: Date;
  /** Fixed text to look for (case-insensitive, never a regex). */
  readonly contains?: string;
  readonly lines: number;
}

/** journalctl reads `YYYY-MM-DD HH:MM:SS UTC`. */
const journalTime = (date: Date): string => `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;

interface LogReadStrategy {
  /** Whether --since/--until are applied by the source itself (else the window is the newest lines). */
  readonly timeWindow: boolean;
  read(ref: string, window: LogWindow, scan: number): string;
}

/** Strategy per target type (lookup map). Every `ref` is validated again and quoted. */
const STRATEGIES: Readonly<Record<LogTargetType, LogReadStrategy>> = {
  docker: {
    timeWindow: true,
    read: (ref, w, scan) =>
      [
        "docker logs --timestamps",
        w.since ? `--since ${quote(w.since.toISOString())}` : "",
        w.until ? `--until ${quote(w.until.toISOString())}` : "",
        `--tail ${scan} -- ${quote(ref)} 2>&1`,
      ]
        .filter(Boolean)
        .join(" "),
  },
  journal: {
    timeWindow: true,
    read: (ref, w, scan) =>
      [
        `journalctl --no-pager --utc -o short-iso -u ${quote(ref)}`,
        w.since ? `--since ${quote(journalTime(w.since))}` : "",
        w.until ? `--until ${quote(journalTime(w.until))}` : "",
        `-n ${scan} 2>&1`,
      ]
        .filter(Boolean)
        .join(" "),
  },
  // PM2's default log files; `ref` is the file prefix discovery found in ~/.pm2/logs.
  pm2: {
    timeWindow: false,
    read: (ref, _w, scan) =>
      `tail -n ${scan} -- "$HOME"/.pm2/logs/${quote(`${ref}-out.log`)} "$HOME"/.pm2/logs/${quote(`${ref}-error.log`)} 2>&1`,
  },
  file: {
    timeWindow: false,
    read: (ref, _w, scan) => `tail -n ${scan} -- ${quote(ref)} 2>&1`,
  },
};

export interface BuiltLogCommand {
  readonly command: RemoteCommand;
  /** False for plain files and PM2: their lines carry whatever time format the app writes. */
  readonly timeWindowApplied: boolean;
}

/** Builder: one validated target + window → one capped, quoted read command. */
export const buildLogCommand = (target: LogTarget, window: LogWindow): BuiltLogCommand => {
  const checked = logTargetSchema.parse(target);
  if (!LOG_TARGET_REFS[checked.type].pattern.test(checked.ref)) throw new Error("Invalid log target.");
  const lines = Math.max(1, Math.min(MAX_LINES, Math.trunc(window.lines)));
  const strategy = STRATEGIES[checked.type];
  const contains = window.contains?.trim();
  const read = strategy.read(checked.ref, window, contains ? SEARCH_WINDOW : lines);
  const text = contains ? `${read} | grep -F -i -e ${quote(contains)} | tail -n ${lines}` : read;
  return { command: fromTemplate(text), timeWindowApplied: strategy.timeWindow };
};

/** Fixed commands, no inputs. */
export const PROBE = fromTemplate('printf "%s\\n" "$(id -un)" "$(hostname)" "$(date +%z)" "$(uname -sr)"');

/** Discovery (Test connection): what could be read. Each prints one candidate per line; errors are dropped. */
export const DISCOVERY: Readonly<Record<LogTargetType, RemoteCommand>> = {
  docker: fromTemplate("docker ps --format '{{.Names}}' 2>/dev/null"),
  pm2: fromTemplate('ls -1 "$HOME"/.pm2/logs 2>/dev/null'),
  journal: fromTemplate(
    "systemctl list-units --type=service --state=running --no-legend --plain --no-pager 2>/dev/null",
  ),
  file: fromTemplate(
    "ls -1 /var/log/nginx/*.log /var/log/apache2/*.log /var/log/httpd/*log /var/log/syslog /var/log/messages 2>/dev/null",
  ),
};

/** Output of a discovery command → candidate refs (lookup map). */
const DISCOVERY_PARSERS: Readonly<Record<LogTargetType, (lines: readonly string[]) => string[]>> = {
  docker: (lines) => [...lines],
  pm2: (lines) => [...new Set(lines.flatMap((l) => /^(.+)-(?:out|error)\.log$/.exec(l)?.[1] ?? []))],
  journal: (lines) => lines.map((l) => l.split(/\s+/)[0] ?? ""),
  file: (lines) => [...lines],
};

export const parseDiscovery = (type: LogTargetType, output: string): LogTarget[] =>
  DISCOVERY_PARSERS[type](
    output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  ).flatMap((ref) => {
    const target = logTargetSchema.safeParse({ type, ref });
    return target.success ? [target.data] : [];
  });
