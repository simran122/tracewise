import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCatalog } from "../../../src/server/agents/agent-catalog.js";
import { describe, expect, it } from "vitest";
import { ClaudeCommandBuilder } from "../../../src/server/claude/session-spec.js";
import { Run } from "../../../src/server/domain/run/run.js";
import {
  APPROVE_TOOL,
  GuardedSessionPolicy,
  RunWorkspaces,
} from "../../../src/server/orchestrator/guarded-session-policy.js";
import { PermissionSessionRegistry } from "../../../src/server/permissions/permission-sessions.js";
import { sampleRequest } from "../../support/samples.js";

const valueAfter = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? "";

describe("GuardedSessionPolicy", () => {
  const registry = new PermissionSessionRegistry();
  const workspaces = new RunWorkspaces();
  const options = {
    bridge: { command: "/usr/bin/node", args: ["bridge.js"] },
    permissionUrl: "http://127.0.0.1:4317/internal/permission",
    trustedDocDomains: ["github.com"],
    approvalTimeoutMs: 1000,
    dataBridge: { command: "/usr/bin/node", args: ["data-bridge.js"] },
    internalUrl: "http://127.0.0.1:4317",
    dataTools: () => ["data_sources_list", "server_fix"],
    readOnlyDataTools: () => ["data_sources_list"],
    skills: { forAgent: () => [] },
  };
  const policy = new GuardedSessionPolicy(registry, workspaces, options);
  const run = new Run("run-1", sampleRequest(), new Date());

  it("routes every prompt through the approval bridge with a session-scoped token", () => {
    const spec = policy.apply(new ClaudeCommandBuilder("/repos/shop-web", "p", "opus"), {
      run,
      source: { phase: "triage" },
    }).value;
    const process = ClaudeCommandBuilder.from(spec).build("claude", {});

    expect(valueAfter(process.args, "--permission-prompts")).toBe("host");
    expect(valueAfter(process.args, "--permission-prompt-tool")).toBe(APPROVE_TOOL);
    expect(process.args).toContain("--strict-mcp-config");
    expect(process.env["MCP_TOOL_TIMEOUT"]).toBe("61000");

    const settings = JSON.parse(valueAfter(process.args, "--settings")) as {
      permissions: { deny: string[] };
    };
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", "Read(**/.env)"]));
    expect(process.args).toContain("Bash(ssh:*)");

    const configPath = valueAfter(process.args, "--mcp-config");
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcpServers: Record<string, { env: Record<string, string> }>;
    };
    const token = config.mcpServers["dbg-bridge"]?.env["DBG_SESSION_TOKEN"] ?? "";
    // dbg-data uses the same session token and only knows the server URL: no secrets in the config.
    expect(config.mcpServers["dbg-data"]?.env).toEqual({
      DBG_INTERNAL_URL: "http://127.0.0.1:4317",
      DBG_SESSION_TOKEN: token,
    });
    expect(valueAfter(process.args, "--allowedTools")).toContain("mcp__dbg-data__data_sources_list");
    // Fix actions are never pre-approved: each call goes through the permission chain.
    expect(process.args).not.toContain("mcp__dbg-data__server_fix");
    expect(registry.resolve(token)).toMatchObject({
      runId: "run-1",
      projectId: "sample-shop",
      source: { phase: "triage" },
      mode: "manual",
    });
    expect(registry.resolve("forged-token")).toBeNull();

    registry.revokeLease("run-1");
    workspaces.release("run-1");
    expect(registry.resolve(token)).toBeNull();
    expect(existsSync(configPath)).toBe(false);
  });

  it("keeps a chat Lead's token and files when the run's own sessions are released, and frees them with its lease", () => {
    const spec = policy.apply(new ClaudeCommandBuilder("/repos/shop-web", "p", "sonnet"), {
      run,
      source: { phase: "triage" },
      lease: "run-1:chat",
    }).value;
    const configPath = valueAfter(ClaudeCommandBuilder.from(spec).build("claude", {}).args, "--mcp-config");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcpServers: Record<string, { env: Record<string, string> }>;
    };
    const token = config.mcpServers["dbg-bridge"]?.env["DBG_SESSION_TOKEN"] ?? "";

    // A fix (or the run) ending frees only its own sessions: the chat Lead keeps working.
    registry.revokeLease("run-1");
    workspaces.release("run-1");
    expect(registry.resolve(token)).toMatchObject({ runId: "run-1" });
    expect(existsSync(configPath)).toBe(true);

    registry.revokeLease("run-1:chat");
    workspaces.release("run-1:chat");
    expect(registry.resolve(token)).toBeNull();
    expect(existsSync(configPath)).toBe(false);
  });

  it("gives a session only its agent's approved skills, as a plugin, with the Skill tool", () => {
    const skillDir = mkdtempSync(join(tmpdir(), "skill-"));
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: systematic-debugging\ndescription: d\n---\n");
    const withSkills = new GuardedSessionPolicy(new PermissionSessionRegistry(), new RunWorkspaces(), {
      ...options,
      skills: {
        forAgent: (agent) =>
          agent === "dbg-frontend-debugger" ? [{ name: "systematic-debugging", dir: skillDir }] : [],
      },
    });
    const build = (agent: string) =>
      ClaudeCommandBuilder.from(
        withSkills.apply(
          new ClaudeCommandBuilder("/repos/shop-web", "p", "opus").asAgent(
            agent,
            new AgentCatalog().definitions("opus"),
          ),
          { run, source: { phase: "repoInvestigation", repoId: "shop-web" } },
        ).value,
      ).build("claude", {});

    const frontend = build("dbg-frontend-debugger");
    const plugin = valueAfter(frontend.args, "--plugin-dir");
    expect(readFileSync(join(plugin, "skills/systematic-debugging/SKILL.md"), "utf8")).toContain(
      "systematic-debugging",
    );
    expect(JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"), "utf8"))).toMatchObject({
      name: "tracewise-skills",
    });
    const agents = JSON.parse(valueAfter(frontend.args, "--agents")) as Record<string, { tools?: string[] }>;
    expect(agents["dbg-frontend-debugger"]?.tools).toContain("Skill");

    const api = build("dbg-api-debugger");
    expect(api.args).not.toContain("--plugin-dir");
  });
});
