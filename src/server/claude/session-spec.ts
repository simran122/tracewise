import type { AgentDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { EffortLevel } from "../../shared/constants.js";
import { ValidationError } from "../core/errors.js";
import type { InteractiveProcessSpec, ProcessSpec } from "../core/process.js";

/** Permission modes we allow. `bypassPermissions` and `auto` are deliberately unrepresentable. */
export type SessionPermissionMode = "manual" | "acceptEdits" | "plan" | "dontAsk";
export type SettingSource = "user" | "project" | "local";

export interface SessionSpec {
  readonly cwd: string;
  readonly prompt: string;
  readonly model: string;
  /** `--effort`; null leaves it to the CLI. */
  readonly effort: EffortLevel | null;
  readonly agent: string | null;
  readonly agents: Readonly<Record<string, AgentDefinition>>;
  readonly appendSystemPrompt: string | null;
  readonly jsonSchema: Readonly<Record<string, unknown>> | null;
  readonly permissionMode: SessionPermissionMode;
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[];
  /** "none" auto-denies anything that would prompt; "host" routes prompts to `permissionPromptTool`. */
  readonly permissionPrompts: "host" | "none";
  readonly permissionPromptTool: string | null;
  readonly mcpConfigPaths: readonly string[];
  readonly strictMcpConfig: boolean;
  readonly addDirs: readonly string[];
  /** Load CLAUDE.md from --add-dir directories (spike #5). */
  readonly loadAddDirClaudeMd: boolean;
  readonly settingSources: readonly SettingSource[];
  readonly sandbox: boolean;
  /**
   * Fix phase: the most one Bash command may run (`BASH_MAX_TIMEOUT_MS` caps whatever timeout the agent asks for),
   * with background tasks off, so a command that reaches it stops instead of moving to the background and holding
   * the session open (Claude Code tools reference, "Foreground commands that move to the background"). null: CLI
   * defaults.
   */
  readonly bashTimeoutCapMs: number | null;
  readonly resumeSessionId: string | null;
  readonly chrome: boolean;
  /** `--plugin-dir`: the app's plugin of approved skills for this session's agent (PLAN §10c). */
  readonly pluginDirs: readonly string[];
  readonly restricted: boolean;
  /** No built-in tools and no skills or slash commands (`--tools ""`, `--disable-slash-commands`): text in, text out. */
  readonly noTools: boolean;
  /** Claude Code permission deny rules (e.g. `Read(~/.ssh/**)`), passed via --settings. Enforced before any prompt. */
  readonly denyRules: readonly string[];
  /** Extra environment for the claude process. Never secrets (PLAN §9.5). */
  readonly extraEnv: Readonly<Record<string, string>>;
}

/** Built-in tool through which `--json-schema` results are returned (observed in a recorded run). */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/**
 * The sandbox as runs use it. `network.allowLocalBinding` lets sandboxed commands reach services on localhost (a dev
 * database or cache on your Mac); without it they can't connect there. macOS only: on Linux a sandboxed command's
 * localhost is its own (Claude Code sandboxing docs, "A command fails to reach a server on localhost").
 */
const SANDBOX_ON = { enabled: true, network: { allowLocalBinding: true } } as const;

/** Environment variables that would switch Claude Code away from the subscription login. */
const BILLING_OVERRIDE_ENV: ReadonlySet<string> = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

/** The environment for any `claude` process: set values only, never one that moves it off your subscription. */
export const subscriptionEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !BILLING_OVERRIDE_ENV.has(entry[0]),
    ),
  );

/**
 * Builder for one headless Claude Code invocation. Owns every CLI flag in one place
 * and rejects inconsistent combinations before a process is ever spawned.
 */
export class ClaudeCommandBuilder {
  private spec: SessionSpec;

  constructor(cwd: string, prompt: string, model: string) {
    this.spec = {
      cwd,
      prompt,
      model,
      effort: null,
      agent: null,
      agents: {},
      appendSystemPrompt: null,
      jsonSchema: null,
      permissionMode: "manual",
      allowedTools: [],
      disallowedTools: [],
      permissionPrompts: "none",
      permissionPromptTool: null,
      mcpConfigPaths: [],
      strictMcpConfig: true,
      addDirs: [],
      loadAddDirClaudeMd: false,
      settingSources: ["project"],
      sandbox: false,
      bashTimeoutCapMs: null,
      resumeSessionId: null,
      chrome: false,
      pluginDirs: [],
      restricted: false,
      noTools: false,
      denyRules: [],
      extraEnv: {},
    };
  }

  static from(spec: SessionSpec): ClaudeCommandBuilder {
    const builder = new ClaudeCommandBuilder(spec.cwd, spec.prompt, spec.model);
    builder.spec = spec;
    return builder;
  }

  withPrompt(prompt: string): this {
    return this.with({ prompt });
  }

  asAgent(name: string, agents: Readonly<Record<string, AgentDefinition>>): this {
    return this.with({ agent: name, agents });
  }

  /** Adds tools to every agent definition that has an explicit tool list, except the named agents. */
  grantTools(tools: readonly string[], except: readonly string[] = []): this {
    const agents = Object.fromEntries(
      Object.entries(this.spec.agents).map(([name, definition]) => [
        name,
        definition.tools && !except.includes(name)
          ? { ...definition, tools: [...new Set([...definition.tools, ...tools])] }
          : definition,
      ]),
    );
    return this.with({ agents });
  }

  appendSystemPrompt(prompt: string): this {
    return this.with({ appendSystemPrompt: prompt });
  }

  structuredOutput(jsonSchema: Readonly<Record<string, unknown>>): this {
    return this.with({ jsonSchema });
  }

  permissions(options: {
    mode: SessionPermissionMode;
    allowedTools: readonly string[];
    disallowedTools: readonly string[];
    prompts: "host" | "none";
    promptTool?: string;
  }): this {
    return this.with({
      permissionMode: options.mode,
      allowedTools: options.allowedTools,
      disallowedTools: options.disallowedTools,
      permissionPrompts: options.prompts,
      permissionPromptTool: options.promptTool ?? null,
    });
  }

  mcpConfigs(paths: readonly string[], strict: boolean): this {
    return this.with({ mcpConfigPaths: paths, strictMcpConfig: strict });
  }

  additionalDirectories(dirs: readonly string[], loadClaudeMd: boolean): this {
    return this.with({ addDirs: dirs, loadAddDirClaudeMd: loadClaudeMd });
  }

  settingSources(sources: readonly SettingSource[]): this {
    return this.with({ settingSources: sources });
  }

  sandbox(enabled: boolean): this {
    return this.with({ sandbox: enabled });
  }

  capBashTimeout(ms: number | null): this {
    return this.with({ bashTimeoutCapMs: ms });
  }

  effort(level: EffortLevel | null): this {
    return this.with({ effort: level });
  }

  resume(sessionId: string): this {
    return this.with({ resumeSessionId: sessionId });
  }

  chrome(enabled: boolean): this {
    return this.with({ chrome: enabled });
  }

  /** Claude in Chrome for this session, with its tools granted to the agent; null: no browser. */
  useBrowser(tools: readonly string[] | null): this {
    return tools ? this.chrome(true).grantTools(tools) : this.chrome(false);
  }

  /** Skills from these plugin folders, with the `Skill` tool granted to the agent so it can use them. */
  useSkillPlugins(dirs: readonly string[]): this {
    return dirs.length === 0 ? this : this.with({ pluginDirs: dirs }).grantTools(["Skill"]);
  }

  deny(rules: readonly string[]): this {
    return this.with({ denyRules: rules });
  }

  environment(env: Readonly<Record<string, string>>): this {
    return this.with({ extraEnv: env });
  }

  restricted(enabled: boolean): this {
    return this.with({ restricted: enabled });
  }

  /** Only the structured-output tool remains (spike, P4d): for small in-app tasks that just answer. */
  withoutTools(): this {
    return this.with({ noTools: true });
  }

  get value(): SessionSpec {
    return this.spec;
  }

  /** Produces the process to launch. The prompt travels via stdin, never argv. */
  build(claudeBin: string, baseEnv: Readonly<Record<string, string | undefined>>): ProcessSpec {
    this.validate(true);
    return { ...this.command(claudeBin, baseEnv), stdin: this.spec.prompt };
  }

  /**
   * A process that stays open for several messages (`--input-format stream-json`): each message is written to its
   * stdin later, one user line per turn, so no prompt is sent at start (spike, P4d).
   */
  buildInteractive(
    claudeBin: string,
    baseEnv: Readonly<Record<string, string | undefined>>,
  ): InteractiveProcessSpec {
    this.validate(false);
    const command = this.command(claudeBin, baseEnv);
    return { ...command, args: [...command.args, "--input-format", "stream-json"] };
  }

  private command(
    claudeBin: string,
    baseEnv: Readonly<Record<string, string | undefined>>,
  ): InteractiveProcessSpec {
    const spec = this.withStructuredOutputTool(this.spec);
    // Partial messages: text streams to the chat as it's written, like Claude Code, instead of a whole message later.
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--model",
      spec.model,
    ];
    if (spec.effort) args.push("--effort", spec.effort);
    const push = (flag: string, ...values: readonly string[]): void => {
      args.push(flag, ...values);
    };

    push("--permission-mode", spec.permissionMode);
    push("--permission-prompts", spec.permissionPrompts);
    if (spec.permissionPromptTool) push("--permission-prompt-tool", spec.permissionPromptTool);
    if (spec.allowedTools.length > 0) push("--allowedTools", ...spec.allowedTools);
    if (spec.disallowedTools.length > 0) push("--disallowedTools", ...spec.disallowedTools);
    push("--setting-sources", spec.settingSources.join(","));
    push(
      "--settings",
      JSON.stringify({
        sandbox: spec.sandbox ? SANDBOX_ON : { enabled: false },
        // Runs are independent of your own Claude Code: never your auto-memory (read or write), nor its background
        // consolidation. Your user settings, CLAUDE.md, skills, plugins, MCP servers and hooks are already kept out
        // by --setting-sources project and --strict-mcp-config.
        autoMemoryEnabled: false,
        autoDreamEnabled: false,
        ...(spec.denyRules.length > 0 ? { permissions: { deny: spec.denyRules } } : {}),
      }),
    );
    if (spec.mcpConfigPaths.length > 0) push("--mcp-config", ...spec.mcpConfigPaths);
    if (spec.strictMcpConfig) push("--strict-mcp-config");
    if (spec.addDirs.length > 0) push("--add-dir", ...spec.addDirs);
    if (Object.keys(spec.agents).length > 0) push("--agents", JSON.stringify(spec.agents));
    if (spec.agent) push("--agent", spec.agent);
    if (spec.appendSystemPrompt) push("--append-system-prompt", spec.appendSystemPrompt);
    if (spec.jsonSchema) push("--json-schema", JSON.stringify(spec.jsonSchema));
    if (spec.resumeSessionId) push("--resume", spec.resumeSessionId);
    push(spec.chrome ? "--chrome" : "--no-chrome");
    for (const dir of spec.pluginDirs) push("--plugin-dir", dir);
    if (spec.restricted) push("--restricted");
    if (spec.noTools) push("--tools", "", "--disable-slash-commands");

    return { command: claudeBin, args, cwd: spec.cwd, env: this.buildEnv(baseEnv) };
  }

  /**
   * `--json-schema` delivers the result through the built-in `StructuredOutput` tool. Agents with an explicit
   * tool list would otherwise lack it, so whenever a schema is required the tool is added to every agent's
   * tools and to the allowlist.
   */
  private withStructuredOutputTool(spec: SessionSpec): SessionSpec {
    if (!spec.jsonSchema) return spec;
    const agents = Object.fromEntries(
      Object.entries(spec.agents).map(([name, definition]) => [
        name,
        definition.tools && !definition.tools.includes(STRUCTURED_OUTPUT_TOOL)
          ? { ...definition, tools: [...definition.tools, STRUCTURED_OUTPUT_TOOL] }
          : definition,
      ]),
    );
    const allowedTools =
      spec.allowedTools.length > 0 && !spec.allowedTools.includes(STRUCTURED_OUTPUT_TOOL)
        ? [...spec.allowedTools, STRUCTURED_OUTPUT_TOOL]
        : spec.allowedTools;
    return { ...spec, agents, allowedTools };
  }

  private buildEnv(baseEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
    return subscriptionEnv({
      ...baseEnv,
      ...(this.spec.loadAddDirClaudeMd ? { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } : {}),
      ...(this.spec.bashTimeoutCapMs === null
        ? {}
        : {
            BASH_MAX_TIMEOUT_MS: String(this.spec.bashTimeoutCapMs),
            CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
          }),
      ...this.spec.extraEnv,
    });
  }

  private validate(needsPrompt: boolean): void {
    const spec = this.spec;
    if (!spec.cwd) throw new ValidationError("Session needs a working directory");
    if (needsPrompt && !spec.prompt.trim()) throw new ValidationError("Session needs a prompt");
    if (spec.permissionPromptTool && spec.permissionPrompts !== "host") {
      throw new ValidationError("A permission prompt tool requires permission prompts to go to the host");
    }
    if (spec.agent && !(spec.agent in spec.agents)) {
      throw new ValidationError(`Agent "${spec.agent}" is not among the provided agent definitions`);
    }
    const overlap = spec.allowedTools.filter((tool) => spec.disallowedTools.includes(tool));
    if (overlap.length > 0)
      throw new ValidationError(`Tools both allowed and disallowed: ${overlap.join(", ")}`);
  }

  private with(patch: Partial<SessionSpec>): this {
    this.spec = { ...this.spec, ...patch };
    return this;
  }
}
