import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { errorMessage } from "../core/errors.js";
import { type FixActionCatalog, previewText } from "../data/fix-actions.js";
import type { LookOnlyTabs } from "../browser/look-only-tabs.js";
import { CommandAnalyzer } from "./command-analyzer.js";
import {
  type PermissionRequest,
  PermissionHandler,
  type Verdict,
  ask,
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

const REMOTE_PROGRAMS = new Set([
  "ssh",
  "scp",
  "sftp",
  "mosh",
  "telnet",
  "nc",
  "ncat",
  "socat",
  "ftp",
  "rsh",
]);

/** 2. Agents reach servers only through the app's connectors, never with your SSH keys. */
export class RemoteAccessHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!isBash(request)) return null;
    const message =
      "Blocked: agents reach servers only through the app's connectors, never over SSH from your Mac.";
    for (const { program, args } of bashCommands(request)) {
      if (REMOTE_PROGRAMS.has(program)) return deny(message);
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
 * 4. Fix actions change a machine: never in production. Everywhere else each one asks, showing the exact command
 * and how to undo it (Auto mode approves it without asking).
 */
export class FixActionHandler extends PermissionHandler {
  constructor(private readonly fixes: FixActionCatalog) {
    super();
  }

  protected evaluate(request: PermissionRequest): Verdict | null {
    if (!this.fixes.isFixAction(request.toolName)) return null;
    if (!request.environment.allowsMachineFixes) {
      return deny(
        `Blocked: ${request.environment.kind} is read-only. Put this fix in the RCA for the user to apply.`,
      );
    }
    try {
      return ask(previewText(this.fixes.preview(request.toolName, request.input)));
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

/**
 * 6. The browser may open the project's app URLs for the run's environment, and its "other sites" to look at only
 * (Grafana, Sentry, …): on a tab showing one of those, clicking, typing and scripts are refused in every mode.
 */
export class BrowserScopeHandler extends PermissionHandler {
  constructor(private readonly tabs: LookOnlyTabs) {
    super();
  }

  protected evaluate(request: PermissionRequest): Verdict | null {
    const tabId = request.input["tabId"];
    const tab = typeof tabId === "number" ? tabId : null;
    if (request.toolName === "mcp__claude-in-chrome__navigate") return this.navigate(request, tab);
    if (tab !== null && isBrowserInteraction(request) && this.tabs.isLookOnly(request.runId, tab)) {
      return deny(
        "Blocked: this tab shows a look-only site. Read the page, console and network, or take a screenshot; " +
          "don't click, type or run scripts there.",
      );
    }
    return null;
  }

  private navigate(request: PermissionRequest, tab: number | null): Verdict | null {
    const url = stringInput(request, "url") ?? "";
    const { allowedOrigins, lookOnlyOrigins, kind } = request.environment;
    if (/^(back|forward)$/i.test(url)) {
      if (tab !== null) this.tabs.movedInHistory(request.runId, tab);
      return null;
    }
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return deny(`Blocked: "${url}" is not a valid URL.`);
    }
    if (allowedOrigins.includes(origin)) {
      if (tab !== null) this.tabs.opened(request.runId, tab, false);
      return null;
    }
    if (lookOnlyOrigins.includes(origin)) {
      // The mark follows the tab, so a look-only site opens only in a tab named by id.
      if (tab === null) {
        return deny(
          "Open look-only sites in a tab you name: pass tabId (from tabs_context_mcp or tabs_create_mcp).",
        );
      }
      this.tabs.opened(request.runId, tab, true);
      return null;
    }
    const allowed = [...allowedOrigins, ...lookOnlyOrigins.map((o) => `${o} (look only)`)];
    return deny(
      `Blocked: the browser may only open this project's ${kind} URLs (${allowed.join(", ") || "none configured"}).`,
    );
  }
}

/** 7. File tools stay inside the project's repos. */
export class PathScopeHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    const paths = toolPaths(request).map((path) => resolve(path));
    if (paths.length === 0) return null;
    const outside = paths.find((path) => !request.repoPaths.some((repo) => isInside(path, repo)));
    return outside ? deny(`Blocked: ${outside} is outside this project's repositories.`) : null;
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
