import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { errorMessage } from "../core/errors.js";
import { type FixActionCatalog, approvalText } from "../data/fix-actions.js";
import { CommandAnalyzer, namedPaths } from "./command-analyzer.js";
import {
  type PermissionRequest,
  PermissionHandler,
  type Verdict,
  allow,
  ask,
  askAlways,
  deny,
  isBash,
  stringInput,
} from "./permission-chain.js";

const analyzer = new CommandAnalyzer();
const HOME = homedir();

const bashCommands = (request: PermissionRequest): { program: string; args: readonly string[] }[] => {
  const command = stringInput(request, "command");
  return command ? [...analyzer.analyze(command).commands] : [];
};

/** Paths a file tool will touch (Read/Edit/Write/Grep/Glob/NotebookEdit). */
const toolPaths = (request: PermissionRequest): string[] =>
  ["file_path", "path", "notebook_path"].flatMap((key) => {
    const value = stringInput(request, key);
    return value ? [value.replace(/^~(?=\/|$)/, HOME)] : [];
  });

const isInside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const insideRepos = (path: string, repoPaths: readonly string[]): boolean =>
  repoPaths.some((repo) => isInside(resolve(path), repo));

/** Paths a Bash command names, resolved from the session's working directory (`cd` included). */
export const bashPaths = (request: PermissionRequest): string[] =>
  namedPaths(analyzer.analyze(stringInput(request, "command") ?? ""), request.cwd, HOME, existsSync).map(
    (named) => named.path,
  );

/** Locations that hold credentials or the app's own state. */
const SECRET_LOCATIONS = [
  `${HOME}/.ssh`,
  `${HOME}/.debug-agent`,
  `${HOME}/Library/Keychains`,
  `${HOME}/.aws`,
  `${HOME}/.kube`,
  `${HOME}/.docker/config.json`,
  `${HOME}/.netrc`,
  `${HOME}/.npmrc`,
  `${HOME}/.claude.json`,
];
const SECRET_PATTERNS = [
  /\.env(\.|$)/,
  /\/proc\/[^/]+\/environ/,
  /id_(rsa|ed25519|ecdsa)/,
  /\.pem$/,
  /\.key$/,
];
const SECRET_PROGRAMS = new Set(["security", "env", "printenv", "lldb", "gdb", "dtrace", "dtruss"]);

/** 1. Anything that could reveal secrets: credential files, Keychain, environment and process dumps, debuggers. */
export class SecretAccessHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    const message =
      "Blocked: this would expose credentials or secrets. Secrets are never available to agents.";
    const command = stringInput(request, "command") ?? "";
    const touched = [...toolPaths(request), command];
    if (
      touched.some((text) =>
        SECRET_LOCATIONS.some(
          (location) => text.includes(location) || text.includes(location.replace(HOME, "~")),
        ),
      )
    ) {
      return deny(message);
    }
    if (toolPaths(request).some((path) => SECRET_PATTERNS.some((pattern) => pattern.test(path))))
      return deny(message);
    if (isBash(request)) {
      const commands = bashCommands(request);
      if (commands.some((c) => SECRET_PROGRAMS.has(c.program))) return deny(message);
      if (commands.some((c) => c.program === "ps" && c.args.some((arg) => /^-?[a-zA-Z]*[eE]/.test(arg))))
        return deny(message);
      if (SECRET_PATTERNS.some((pattern) => pattern.test(command))) return deny(message);
    }
    return null;
  }
}

/** Log in to or copy from another machine: always remote. */
const SHELL_PROGRAMS = new Set(["ssh", "scp", "sftp", "mosh", "rsh", "ftp"]);

/** Open a raw connection to a host: remote unless every host they name is this Mac (a local service). */
const SOCKET_PROGRAMS = new Set(["nc", "ncat", "telnet", "socat"]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

/**
 * The hosts a socket command names: its arguments that aren't flags or ports (`nc -z localhost 6379`), or the host in
 * socat's addresses (`TCP:127.0.0.1:6379`). Flag values (`-w 3`) are numbers, so they read as ports.
 */
const socketHosts = (program: string, args: readonly string[]): string[] =>
  program === "socat"
    ? args.flatMap((arg) => {
        const host = /^(?:TCP|UDP|TCP4|TCP6|UDP4|UDP6|TCP-CONNECT|OPENSSL)[^:]*:([^:,]+)/i.exec(arg)?.[1];
        return host ? [host] : [];
      })
    : args.filter((arg) => !arg.startsWith("-") && !/^\d+(-\d+)?$/.test(arg));

/** Every host is this Mac, and it names at least one (a bare `nc -l` listener isn't judged here). */
const onlyLoopback = (program: string, args: readonly string[]): boolean => {
  const hosts = socketHosts(program, args);
  return hosts.length > 0 && hosts.every((host) => LOOPBACK_HOSTS.has(host.toLowerCase()));
};

const REMOTE_MESSAGE =
  "Blocked: agents reach other machines only through the app's data tools (servers, databases, APIs), never " +
  "directly from your Mac. Services on localhost are fine.";

/**
 * 2. Agents reach other machines only through the app's connectors, never with your SSH keys or raw sockets.
 * localhost is this Mac, not remote: `nc -z localhost 6379` passes on to the local rules (sandbox, permissions).
 */
export class RemoteAccessHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!isBash(request)) return null;
    const message = REMOTE_MESSAGE;
    for (const { program, args } of bashCommands(request)) {
      if (SHELL_PROGRAMS.has(program)) return deny(message);
      if (SOCKET_PROGRAMS.has(program) && !onlyLoopback(program, args)) return deny(message);
      if (program === "rsync" && args.some((arg) => /^[^/]*:/.test(arg))) return deny(message);
      if (
        program === "kubectl" &&
        args.some((arg) => ["exec", "cp", "port-forward", "attach", "debug"].includes(arg))
      ) {
        return deny(message);
      }
    }
    return null;
  }
}

/** Integration MCP tools whose names read like reads; everything else is treated as a write. */
export const READ_VERBS = /(get|search|list|fetch|lookup|read|view|query)/i;

/** 3. Agents never write to Jira; writes are drafted for the user's explicit approval (PLAN §9.3). */
export class JiraWriteBlockHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!/^mcp__.*(atlassian|jira)/i.test(request.toolName)) return null;
    const action = request.toolName.split("__").at(-1) ?? "";
    return READ_VERBS.test(action)
      ? null
      : deny(
          "Blocked: agents never write to Jira. Put the proposed comment or status change in your findings instead.",
        );
  }
}

/**
 * 3b. Confirmations change Tracewise's own settings (where an API key may be sent): they ask you in every
 * environment, with the exact value, and the gate never answers them itself (not even in Auto mode).
 */
export class ConfirmationHandler extends PermissionHandler {
  constructor(private readonly catalog: FixActionCatalog) {
    super();
  }

  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!this.catalog.isConfirmation(request.toolName)) return null;
    try {
      // Already in place for this project (e.g. the host is already approved): allow it without asking again, so a
      // second agent doesn't re-prompt for the same thing.
      if (this.catalog.confirmationSettled(request.toolName, request.input, request.projectId)) return allow();
      return askAlways(this.catalog.confirmation(request.toolName, request.input));
    } catch (error: unknown) {
      return deny(errorMessage(error));
    }
  }
}

/**
 * 4. Approved actions (fix actions, app calls with a credential), decided by their policy per environment: refused
 * (a fix in production), asked every time even in Auto (an app call in production), or asked in Manual and approved
 * on the record in Auto. Each question shows the exact command or request.
 */
export class FixActionHandler extends PermissionHandler {
  constructor(private readonly fixes: FixActionCatalog) {
    super();
  }

  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!this.fixes.isFixAction(request.toolName)) return null;
    const verdict = this.fixes.verdict(request.toolName, request.environment.kind);
    if (verdict.kind === "refuse") return deny(`Blocked: ${verdict.reason}`);
    try {
      const question = approvalText(verdict, this.fixes.preview(request.toolName, request.input));
      return verdict.kind === "askAlways" ? askAlways(question) : ask(question);
    } catch (error: unknown) {
      return deny(errorMessage(error));
    }
  }
}

const BROWSER_INTERACTION_TOOLS = new Set([
  "mcp__claude-in-chrome__form_input",
  "mcp__claude-in-chrome__javascript_tool",
  "mcp__claude-in-chrome__file_upload",
  "mcp__claude-in-chrome__upload_image",
  "mcp__claude-in-chrome__shortcuts_execute",
]);
const READ_ONLY_COMPUTER_ACTIONS = new Set(["screenshot", "scroll", "wait", "zoom", "scroll_to"]);

export const isBrowserInteraction = (request: PermissionRequest): boolean => {
  if (BROWSER_INTERACTION_TOOLS.has(request.toolName)) return true;
  if (request.toolName !== "mcp__claude-in-chrome__computer") return false;
  const action = stringInput(request, "action") ?? "";
  return !READ_ONLY_COMPUTER_ACTIONS.has(action);
};

/** 5. Production is read-only: no browser interaction there. */
export class ProductionGuardHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (request.environment.kind !== "production") return null;
    if (isBrowserInteraction(request)) {
      return deny(
        "Blocked: production is read-only. You can look at pages and read the console and network, but not click, type or submit.",
      );
    }
    return null;
  }
}

/** Only real web pages: no file:, chrome:, javascript:, data: or other schemes. */
const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/**
 * 6. The browser opens the project's app URLs for the run's environment directly. Any other web page is a question
 * for you (Manual asks, Auto doesn't): you may ask the Lead to visit a site, and agents may need docs or dashboards.
 * Using a page (click, type, scripts) follows the environment's rules either way; production stays look-only.
 */
export class BrowserScopeHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (request.toolName !== "mcp__claude-in-chrome__navigate") return null;
    const url = stringInput(request, "url") ?? "";
    if (/^(back|forward)$/i.test(url)) return null;
    let parsed: URL;
    try {
      // The tool adds https:// when it's missing; so does this check.
      parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
    } catch {
      return deny(`Blocked: "${url}" is not a valid URL.`);
    }
    if (!WEB_PROTOCOLS.has(parsed.protocol)) {
      return deny(
        `Blocked: the browser opens web pages only (http and https), not ${parsed.protocol} addresses.`,
      );
    }
    if (request.environment.allowedOrigins.includes(parsed.origin)) return null;
    return ask(
      `Open ${parsed.origin} in Chrome (not one of this project's ${request.environment.kind} URLs).`,
    );
  }
}

/**
 * 7. File tools stay inside the project's repos. A Bash command naming a path outside them asks you in Manual
 * (via the read-only check) and is denied in Auto, where nobody is asked (PLAN §9.6).
 */
export class PathScopeHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    const outside = toolPaths(request).find((path) => !insideRepos(path, request.repoPaths));
    if (outside) return deny(`Blocked: ${resolve(outside)} is outside this project's repositories.`);
    if (request.mode !== "auto" || !isBash(request)) return null;
    const outsideCommand = bashPaths(request).find((path) => !insideRepos(path, request.repoPaths));
    return outsideCommand
      ? deny(`Blocked in Auto mode: ${outsideCommand} is outside this project's repositories.`)
      : null;
  }
}

/** Programs, or program + argument patterns, that are destructive regardless of mode. */
const DANGEROUS: readonly {
  readonly test: (program: string, args: readonly string[]) => boolean;
  readonly why: string;
}[] = [
  {
    test: (p, a) => p === "rm" && a.some((x) => /^-[a-zA-Z]*[rRf]/.test(x)),
    why: "recursive or forced delete",
  },
  {
    test: (p, a) =>
      p === "git" &&
      a[0] === "push" &&
      a.some((x) => x === "--force" || x === "-f" || x.startsWith("--force")),
    why: "force push",
  },
  { test: (p, a) => p === "git" && a[0] === "reset" && a.includes("--hard"), why: "hard reset" },
  {
    test: (p, a) => p === "git" && a[0] === "clean" && a.some((x) => x.startsWith("-") && x.includes("f")),
    why: "git clean",
  },
  {
    test: (p) =>
      [
        "dd",
        "mkfs",
        "shutdown",
        "reboot",
        "halt",
        "diskutil",
        "launchctl",
        "crontab",
        "chown",
        "sudo",
      ].includes(p),
    why: "system-level change",
  },
  {
    test: (p, a) => p === "chmod" && a.some((x) => x === "-R" || x === "777"),
    why: "recursive permission change",
  },
  {
    test: (p, a) => (p === "kill" || p === "killall" || p === "pkill" ? a.length > 0 : false),
    why: "killing processes (use the remediation actions)",
  },
  {
    test: (p, a) => (p === "npm" || p === "pnpm" || p === "yarn") && a[0] === "publish",
    why: "publishing a package",
  },
  {
    test: (p, a) =>
      p === "docker" &&
      ["rm", "rmi", "system", "volume", "network", "kill", "stop", "restart"].includes(a[0] ?? ""),
    why: "changing containers (use the remediation actions)",
  },
  {
    test: (p, a) =>
      p === "kubectl" &&
      ["delete", "apply", "scale", "rollout", "edit", "patch", "replace", "create"].includes(a[0] ?? ""),
    why: "changing the cluster (use the remediation actions)",
  },
  {
    test: (p) => p === "curl" || p === "wget" || p === "http" || p === "httpie",
    why: "raw network access (use WebFetch for docs)",
  },
];

/** 8. Destructive commands are denied in every mode; machine changes go through the remediation catalog. */
export class DangerousCommandHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!isBash(request)) return null;
    for (const { program, args } of bashCommands(request)) {
      const rule = DANGEROUS.find((candidate) => candidate.test(program, args));
      if (rule) return deny(`Blocked: ${rule.why} is not allowed for agents.`);
    }
    const command = stringInput(request, "command") ?? "";
    if (/\b(drop|truncate)\s+(table|database|schema)\b/i.test(command))
      return deny("Blocked: destructive SQL.");
    return null;
  }
}
