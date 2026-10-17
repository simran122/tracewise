import { basename, resolve } from "node:path";

/** What a shell command line does, as far as the permission chain is concerned. */
export interface CommandAnalysis {
  readonly raw: string;
  /** Each simple command: program (basename) and its arguments, in order. */
  readonly commands: readonly { readonly program: string; readonly args: readonly string[] }[];
  /** `$(…)`, backticks, `<(…)`, `bash -c`, `eval`: the real command can't be known statically. */
  readonly hasDynamicExecution: boolean;
  /** Output redirected into a file (`>`, `>>`, `tee`): the command writes. */
  readonly writesFiles: boolean;
}

/** Prefixes that run another program: skip them to find the real one. */
const WRAPPERS = new Set([
  "sudo",
  "env",
  "nohup",
  "time",
  "nice",
  "command",
  "exec",
  "xargs",
  "timeout",
  "stdbuf",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Splits on shell control operators outside quotes. Conservative: anything odd marks the command dynamic. */
const splitSegments = (command: string): { segments: string[]; dynamic: boolean; redirects: boolean } => {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let dynamic = false;
  let redirects = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    const next = command.charAt(i + 1);
    if (quote) {
      if (ch === "\\" && quote === '"') {
        current += ch + next;
        i++;
        continue;
      }
      if (quote === '"' && (ch === "`" || (ch === "$" && next === "("))) dynamic = true;
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      current += ch + next;
      i++;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(") || ((ch === "<" || ch === ">") && next === "("))
      dynamic = true;
    if (ch === ">" && next === "&") {
      current += ">&";
      i++;
      continue;
    }
    if (ch === "&" && next === ">") {
      redirects = true;
      current += "&>";
      i++;
      continue;
    }
    if (ch === ">") redirects = true;
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      segments.push(current);
      current = "";
      if ((ch === "|" || ch === "&") && next === ch) i++;
      continue;
    }
    current += ch;
  }
  if (quote) dynamic = true;
  segments.push(current);
  return { segments: segments.map((s) => s.trim()).filter(Boolean), dynamic, redirects };
};

const tokenize = (segment: string): string[] => {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
};

export class CommandAnalyzer {
  analyze(command: string): CommandAnalysis {
    const { segments, dynamic, redirects } = splitSegments(command);
    let hasDynamicExecution = dynamic;
    let writesFiles = redirects;

    const commands = segments.flatMap((segment) => {
      const tokens = tokenize(segment).filter((token) => !/^\d*[<>]/.test(token));
      while (tokens.length > 0 && ASSIGNMENT.test(tokens[0] ?? "")) tokens.shift();
      const [first, ...rest] = tokens;
      if (!first) return [];
      const program = basename(first);
      const found = [{ program, args: rest }];
      /*
       * Wrappers (sudo, env, timeout, …) take options and values we can't reliably parse, so every later word
       * is also reported as a possible program. Over-reporting is safe: deny rules may match more often, and
       * the read-only allowlist never accepts wrappers.
       */
      if (WRAPPERS.has(program)) {
        rest.forEach((token, index) => {
          if (token.startsWith("-") || ASSIGNMENT.test(token)) return;
          const candidate = basename(token);
          if (candidate) found.push({ program: candidate, args: rest.slice(index + 1) });
        });
      }
      for (const { program: name, args } of found) {
        if (name === "eval" || name === "source" || name === ".") hasDynamicExecution = true;
        if (SHELLS.has(name) && args.some((arg) => arg === "-c" || arg.startsWith("-c")))
          hasDynamicExecution = true;
        if (name === "tee") writesFiles = true;
      }
      return found;
    });

    return { raw: command, commands, hasDynamicExecution, writesFiles };
  }
}

export interface NamedPath {
  readonly path: string;
  /** A `cd` target: always a directory the command moves into, so it's checked even if it doesn't exist. */
  readonly isCd: boolean;
}

const climbs = (arg: string): boolean => arg.split("/").includes("..");

/** "/Users/me/x" → "/Users". */
const topFolder = (path: string): string => `/${path.split("/")[1] ?? ""}`;

/**
 * Every path a command line names, resolved: `cd` targets (each moves the base for the commands after it),
 * absolute and `~` paths, and relative paths that climb with `..`. Other relative arguments stay under the base.
 * An absolute word is a path when its top folder exists ("/Users/…", "/etc/…"); a grep pattern such as
 * "/api/orders" is not.
 */
export const namedPaths = (
  analysis: CommandAnalysis,
  cwd: string,
  home: string,
  exists: (path: string) => boolean,
): NamedPath[] => {
  const expand = (arg: string): string => arg.replace(/^~(?=\/|$)/, home);
  const found: NamedPath[] = [];
  let base = cwd;
  for (const { program, args } of analysis.commands) {
    if (program === "cd") {
      const target = args.find((arg) => !arg.startsWith("-") || arg === "-");
      base = target === undefined || target === "-" ? home : resolve(base, expand(target));
      found.push({ path: base, isCd: true });
      continue;
    }
    for (const arg of args) {
      if (arg.startsWith("/") || arg.startsWith("~")) {
        const path = resolve(expand(arg));
        if (exists(topFolder(path))) found.push({ path, isCd: false });
      } else if (climbs(arg)) {
        found.push({ path: resolve(base, arg), isCd: false });
      }
    }
  }
  return found;
};
