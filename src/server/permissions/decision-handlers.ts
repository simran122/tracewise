import { CommandAnalyzer } from "./command-analyzer.js";
import { READ_VERBS, bashPaths, insideRepos, isBrowserInteraction } from "./guard-handlers.js";
import { SKILL_PLUGIN } from "../skills/skill-plugin.js";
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

/**
 * A command is read-only only if every program is read-only AND every path it names (`cd` and `..` included)
 * lies inside the project's repos. Reading elsewhere on your Mac asks first.
 */
const isReadOnlyCommand = (request: PermissionRequest): boolean => {
  const analysis = analyzer.analyze(stringInput(request, "command") ?? "");
  if (analysis.hasDynamicExecution || analysis.writesFiles || analysis.commands.length === 0) return false;
  if (!bashPaths(request).every((path) => insideRepos(path, request.repoPaths))) return false;
  return analysis.commands.every(({ program, args }) => {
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

/** 9c. Skills: only the ones you approved in Tracewise; the CLI's bundled skills are refused. */
export class SkillScopeHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (request.toolName !== "Skill") return null;
    return (stringInput(request, "skill") ?? "").startsWith(`${SKILL_PLUGIN}:`)
      ? allow()
      : deny("Only skills approved in Tracewise can be used here. Continue without it.");
  }
}

/** 10. Read-only actions run without asking (they already passed every guard above). */
export class ReadOnlyAllowlistHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (READ_ONLY_TOOLS.has(request.toolName)) return allow();
    if (READ_ONLY_BROWSER_TOOLS.has(request.toolName)) return allow();
    if (isReadOnlyIntegrationTool(request.toolName)) return allow();
    if (request.toolName === "mcp__claude-in-chrome__computer" && !isBrowserInteraction(request))
      return allow();
    if (isBash(request) && isReadOnlyCommand(request)) return allow();
    return null;
  }
}

/**
 * 10a. The run uses Claude Code's sandbox (your choice): a Bash call that asks to leave it
 * (`dangerouslyDisableSandbox`) is a question for you in every mode, Auto included, even for a read-only command.
 * It runs after every deny guard, so a blocked command stays blocked.
 */
export class UnsandboxedCommandHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    return request.sandbox && isBash(request) && request.input["dangerouslyDisableSandbox"] === true
      ? askAlways("Run this command outside the sandbox you chose for this run.")
      : null;
  }
}

const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

/**
 * 11. Whatever is left is a question for you: browser interaction runs on local and asks on dev and staging; repo
 * edits and other actions ask. In Auto mode the gate answers these questions itself (PLAN §9.6); denials above
 * never reach here.
 */
export class ModePolicyHandler extends PermissionHandler {
  protected evaluate(request: PermissionRequest): Verdict | null {
    if (isBrowserInteraction(request)) {
      return request.environment.browserInteraction === "allow"
        ? allow()
        : ask("Interact with the page (click, type, or run script).");
    }
    return ask(
      EDIT_TOOLS.has(request.toolName)
        ? "Edit a file in the repo."
        : `${request.toolName} is outside the read-only list.`,
    );
  }
}
