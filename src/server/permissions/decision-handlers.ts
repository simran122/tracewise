import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { RunMode } from "../../shared/constants.js";
import { CommandAnalyzer } from "./command-analyzer.js";
import { READ_VERBS, isBrowserInteraction } from "./guard-handlers.js";
import {
  type PermissionRequest,
  PermissionHandler,
  type Verdict,
  allow,
  ask,
  deny,
  isBash,
  stringInput,
} from "./permission-chain.js";

const analyzer = new CommandAnalyzer();

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const TOKEN_LIKE = [
  /\beyJ[\w-]{10,}\.[\w-]{10,}/,
  /\b(sk|pk|xox[abpr]|ghp|gho|AKIA)[-_][\w-]{10,}/i,
  /\b[a-f0-9]{32,}\b/i,
  /Bearer\s+\S{12,}/i,
];
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;

/** 9a. Web search queries must not carry secrets, personal data, or internal hostnames. */
export class WebQueryGuardHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (request.toolName !== "WebSearch") return null;
    const query = stringInput(request, "query") ?? "";
    const internal = request.environment.internalHosts.find((host) =>
      query.toLowerCase().includes(host.toLowerCase()),
    );
    const problem = EMAIL.test(query)
      ? "an email address"
      : TOKEN_LIKE.some((pattern) => pattern.test(query))
        ? "something that looks like a token or key"
        : IPV4.test(query)
          ? "an IP address"
          : internal
            ? `an internal hostname (${internal})`
            : null;
    return problem
      ? deny(
          `Blocked: the search query contains ${problem}. Search with generic terms: the error text without project values, library names and versions.`,
        )
      : allow();
  }
}

const hostMatches = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** 9b. WebFetch: trusted documentation domains run directly, anything else needs approval. */
export class WebFetchDomainHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (request.toolName !== "WebFetch") return null;
    const raw = stringInput(request, "url") ?? "";
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return deny(`Blocked: "${raw}" is not a valid URL.`);
    }
    if (url.protocol !== "https:") return deny("Blocked: only https:// documentation pages can be fetched.");
    if (
      [...url.searchParams.values()].some(
        (value) => EMAIL.test(value) || TOKEN_LIKE.some((p) => p.test(value)),
      )
    ) {
      return deny("Blocked: the URL carries data that looks personal or secret.");
    }
    return request.trustedDocDomains.some((domain) => hostMatches(url.hostname, domain))
      ? allow()
      : ask(`Fetch ${url.hostname}, which is not on your trusted documentation list.`);
  }
}

const READ_ONLY_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "ToolSearch",
  "StructuredOutput",
  "TodoWrite",
]);
const READ_ONLY_BROWSER_TOOLS = new Set([
  "mcp__claude-in-chrome__navigate",
  "mcp__claude-in-chrome__read_page",
  "mcp__claude-in-chrome__get_page_text",
  "mcp__claude-in-chrome__find",
  "mcp__claude-in-chrome__read_console_messages",
  "mcp__claude-in-chrome__read_network_requests",
  "mcp__claude-in-chrome__tabs_context_mcp",
  "mcp__claude-in-chrome__tabs_create_mcp",
  "mcp__claude-in-chrome__tabs_close_mcp",
  "mcp__claude-in-chrome__resize_window",
]);
const READ_ONLY_PROGRAMS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "pwd",
  "echo",
  "which",
  "file",
  "stat",
  "du",
  "df",
  "tree",
  "sort",
  "uniq",
  "cut",
  "jq",
  "diff",
]);
const READ_ONLY_GIT = new Set([
  "log",
  "show",
  "diff",
  "blame",
  "status",
  "branch",
  "rev-parse",
  "ls-files",
  "remote",
  "tag",
  "describe",
  "shortlog",
]);

/** Absolute or home-relative path arguments, plus `-C <dir>` style directory flags. */
const pathArguments = (args: readonly string[]): string[] =>
  args
    .filter((arg) => arg.startsWith("/") || arg.startsWith("~"))
    .map((arg) => arg.replace(/^~(?=\/|$)/, homedir()));

const insideRepos = (path: string, repoPaths: readonly string[]): boolean =>
  repoPaths.some((repo) => {
    const rel = relative(repo, resolve(path));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });

/**
 * A command is read-only only if every program is read-only AND every absolute path it names lies inside the
 * project's repos. Reading elsewhere on your Mac asks first.
 */
const isReadOnlyCommand = (command: string, repoPaths: readonly string[]): boolean => {
  const analysis = analyzer.analyze(command);
  if (analysis.hasDynamicExecution || analysis.writesFiles || analysis.commands.length === 0) return false;
  return analysis.commands.every(({ program, args }) => {
    if (!pathArguments(args).every((path) => insideRepos(path, repoPaths))) return false;
    if (READ_ONLY_PROGRAMS.has(program)) return true;
    if (program === "cd") return args.length > 0;
    if (program === "find") return !args.some((arg) => ["-exec", "-execdir", "-delete", "-ok"].includes(arg));
    if (program === "git") {
      const sub = args.find((arg) => !arg.startsWith("-") && !args[args.indexOf(arg) - 1]?.match(/^-C$/));
      return sub !== undefined && READ_ONLY_GIT.has(sub);
    }
    return false;
  });
};

/** Jira / Confluence / Slack MCP reads (get, search, list, …). Writes were already denied by the Jira guard. */
const isReadOnlyIntegrationTool = (toolName: string): boolean =>
  /^mcp__.*(atlassian|jira|confluence|slack)/i.test(toolName) &&
  READ_VERBS.test(toolName.split("__").at(-1) ?? "");

/** 10. Read-only actions run without asking (they already passed every guard above). */
export class ReadOnlyAllowlistHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (READ_ONLY_TOOLS.has(request.toolName)) return allow();
    if (READ_ONLY_BROWSER_TOOLS.has(request.toolName)) return allow();
    if (isReadOnlyIntegrationTool(request.toolName)) return allow();
    if (request.toolName === "mcp__claude-in-chrome__computer" && !isBrowserInteraction(request))
      return allow();
    if (isBash(request) && isReadOnlyCommand(stringInput(request, "command") ?? "", request.repoPaths))
      return allow();
    return null;
  }
}

/** Strategy: what a run's mode does with an action that is neither read-only nor blocked. */
export interface PermissionModeStrategy {
  decide(request: PermissionRequest): Verdict;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

class InvestigateStrategy implements PermissionModeStrategy {
  decide(request: PermissionRequest): Verdict {
    return EDIT_TOOLS.has(request.toolName)
      ? deny("This run is investigation-only: describe the fix and include a diff instead of editing.")
      : ask(`${request.toolName} is outside the read-only list.`);
  }
}

class ApproveEachStrategy implements PermissionModeStrategy {
  decide(request: PermissionRequest): Verdict {
    return ask(
      EDIT_TOOLS.has(request.toolName)
        ? "Edit a file in the repo."
        : `${request.toolName} is outside the read-only list.`,
    );
  }
}

/** Repo edits are accepted automatically (paths were already scoped); everything else still asks. */
class AutoEditsStrategy implements PermissionModeStrategy {
  decide(request: PermissionRequest): Verdict {
    return EDIT_TOOLS.has(request.toolName)
      ? allow()
      : ask(`${request.toolName} is outside the read-only list.`);
  }
}

export const MODE_STRATEGIES: ReadonlyMap<RunMode, PermissionModeStrategy> = new Map<
  RunMode,
  PermissionModeStrategy
>([
  ["investigate", new InvestigateStrategy()],
  ["approve", new ApproveEachStrategy()],
  ["autoEdits", new AutoEditsStrategy()],
]);

/** 11. Delegates to the run's mode strategy. Browser interaction outside production asks (dev, staging) or runs (local). */
export class ModePolicyHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (isBrowserInteraction(request)) {
      return request.environment.browserInteraction === "allow"
        ? allow()
        : ask("Interact with the page (click, type, or run script).");
    }
    const strategy = MODE_STRATEGIES.get(request.mode);
    return strategy ? strategy.decide(request) : deny(`Unknown run mode ${request.mode}.`);
  }
}
