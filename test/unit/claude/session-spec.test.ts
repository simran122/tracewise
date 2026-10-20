import { describe, expect, it } from "vitest";
import { ClaudeCommandBuilder } from "../../../src/server/claude/session-spec.js";
import { ValidationError } from "../../../src/server/core/errors.js";

const valueAfter = (args: readonly string[], flag: string): string | undefined =>
  args[args.indexOf(flag) + 1];

describe("ClaudeCommandBuilder", () => {
  it("builds a headless stream-json invocation with the prompt on stdin, not argv", () => {
    const spec = new ClaudeCommandBuilder("/repo", "find the bug", "opus").build("claude", {});
    expect(spec.command).toBe("claude");
    expect(spec.cwd).toBe("/repo");
    expect(spec.stdin).toBe("find the bug");
    expect(spec.args).not.toContain("find the bug");
    expect(spec.args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    expect(valueAfter(spec.args, "--model")).toBe("opus");
    expect(valueAfter(spec.args, "--permission-prompts")).toBe("none");
    expect(spec.args).toContain("--strict-mcp-config");
    expect(spec.args).toContain("--no-chrome");
    // No effort chosen: the CLI's default.
    expect(spec.args).not.toContain("--effort");
    // Independent of your own Claude Code: no user settings, no auto-memory.
    expect(valueAfter(spec.args, "--setting-sources")).toBe("project");
    expect(JSON.parse(valueAfter(spec.args, "--settings") ?? "{}")).toMatchObject({
      autoMemoryEnabled: false,
      autoDreamEnabled: false,
    });
  });

  it("leaves a small task no tools, skills or slash commands, only the structured answer", () => {
    const spec = new ClaudeCommandBuilder("/data", "title this", "haiku")
      .restricted(true)
      .withoutTools()
      .structuredOutput({ type: "object" })
      .build("claude", {});
    expect(spec.args).toContain("--restricted");
    expect(valueAfter(spec.args, "--tools")).toBe("");
    expect(spec.args).toContain("--disable-slash-commands");
    expect(new ClaudeCommandBuilder("/repo", "p", "opus").build("claude", {}).args).not.toContain("--tools");
  });

  it("passes the run's model effort", () => {
    const spec = new ClaudeCommandBuilder("/repo", "p", "opus").effort("xhigh").build("claude", {});
    expect(valueAfter(spec.args, "--effort")).toBe("xhigh");
  });

  it("strips billing overrides so runs always use the subscription login", () => {
    const spec = new ClaudeCommandBuilder("/repo", "p", "opus").build("claude", {
      ANTHROPIC_API_KEY: "sk-test",
      ANTHROPIC_AUTH_TOKEN: "token",
      PATH: "/usr/bin",
      UNSET: undefined,
    });
    expect(spec.env).toEqual({ PATH: "/usr/bin" });
  });

  it("serialises agents, json schema, sandbox settings, resume and extra dirs", () => {
    const spec = new ClaudeCommandBuilder("/repo", "p", "opus")
      .asAgent("dbg-triage", { "dbg-triage": { description: "d", prompt: "x" } })
      .structuredOutput({ type: "object" })
      .sandbox(true)
      .resume("session-1")
      .additionalDirectories(["/other"], true)
      .build("claude", {});
    expect(JSON.parse(valueAfter(spec.args, "--agents") ?? "{}")).toHaveProperty("dbg-triage");
    expect(valueAfter(spec.args, "--agent")).toBe("dbg-triage");
    expect(valueAfter(spec.args, "--json-schema")).toBe('{"type":"object"}');
    // Sandbox on: services on localhost (a dev database) stay reachable (macOS, `network.allowLocalBinding`).
    expect(valueAfter(spec.args, "--settings")).toBe(
      '{"sandbox":{"enabled":true,"network":{"allowLocalBinding":true}},"autoMemoryEnabled":false,"autoDreamEnabled":false}',
    );
    expect(valueAfter(spec.args, "--resume")).toBe("session-1");
    expect(valueAfter(spec.args, "--add-dir")).toBe("/other");
    expect(spec.env["CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD"]).toBe("1");
  });

  it("caps Bash timeouts and turns background tasks off only when asked (fix sessions)", () => {
    const capped = new ClaudeCommandBuilder("/repo", "p", "opus").capBashTimeout(180_000).build("claude", {});
    expect(capped.env["BASH_MAX_TIMEOUT_MS"]).toBe("180000");
    expect(capped.env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"]).toBe("1");
    const plain = new ClaudeCommandBuilder("/repo", "p", "opus").sandbox(false).build("claude", {});
    expect(plain.env["BASH_MAX_TIMEOUT_MS"]).toBeUndefined();
    expect(plain.env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"]).toBeUndefined();
    expect(valueAfter(plain.args, "--settings")).toContain('"sandbox":{"enabled":false}');
  });

  it("gives agents with explicit tools the StructuredOutput tool when a schema is required", () => {
    const agents = {
      "dbg-triage": { description: "d", prompt: "x", tools: ["Read"] },
      inherit: { description: "d", prompt: "x" },
    };
    const withSchema = new ClaudeCommandBuilder("/repo", "p", "opus")
      .asAgent("dbg-triage", agents)
      .permissions({ mode: "manual", allowedTools: ["Read"], disallowedTools: [], prompts: "none" })
      .structuredOutput({ type: "object" })
      .build("claude", {});
    const sent = JSON.parse(valueAfter(withSchema.args, "--agents") ?? "{}") as Record<
      string,
      { tools?: string[] }
    >;
    expect(sent["dbg-triage"]?.tools).toEqual(["Read", "StructuredOutput"]);
    expect(sent["inherit"]?.tools).toBeUndefined();
    expect(withSchema.args).toContain("StructuredOutput");

    const withoutSchema = new ClaudeCommandBuilder("/repo", "p", "opus")
      .asAgent("dbg-triage", agents)
      .build("claude", {});
    expect(valueAfter(withoutSchema.args, "--agents")).not.toContain("StructuredOutput");
  });

  it("passes each tool rule as its own argv element so rules with spaces survive", () => {
    const spec = new ClaudeCommandBuilder("/repo", "p", "opus")
      .permissions({
        mode: "manual",
        allowedTools: ["Read", "Bash(git log:*)"],
        disallowedTools: ["Edit"],
        prompts: "none",
      })
      .build("claude", {});
    const start = spec.args.indexOf("--allowedTools");
    expect(spec.args.slice(start + 1, start + 3)).toEqual(["Read", "Bash(git log:*)"]);
  });

  it.each([
    ["an empty prompt", () => new ClaudeCommandBuilder("/repo", "  ", "opus")],
    [
      "a prompt tool without host prompts",
      () =>
        new ClaudeCommandBuilder("/repo", "p", "opus").permissions({
          mode: "manual",
          allowedTools: [],
          disallowedTools: [],
          prompts: "none",
          promptTool: "mcp__bridge__approve",
        }),
    ],
    ["an unknown agent", () => new ClaudeCommandBuilder("/repo", "p", "opus").asAgent("ghost", {})],
    [
      "a tool both allowed and disallowed",
      () =>
        new ClaudeCommandBuilder("/repo", "p", "opus").permissions({
          mode: "manual",
          allowedTools: ["Read"],
          disallowedTools: ["Read"],
          prompts: "none",
        }),
    ],
  ])("rejects %s", (_label, make) => {
    expect(() => make().build("claude", {})).toThrow(ValidationError);
  });
});
