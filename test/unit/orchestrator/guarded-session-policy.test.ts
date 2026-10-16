import { existsSync, readFileSync, statSync } from "node:fs";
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
  const policy = new GuardedSessionPolicy(registry, workspaces, {
    bridge: { command: "/usr/bin/node", args: ["bridge.js"] },
    permissionUrl: "http://127.0.0.1:4317/internal/permission",
    trustedDocDomains: ["github.com"],
    approvalTimeoutMs: 1000,
  });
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
    expect(registry.resolve(token)).toMatchObject({
      runId: "run-1",
      source: { phase: "triage" },
      mode: "approve",
    });
    expect(registry.resolve("forged-token")).toBeNull();

    registry.revokeRun("run-1");
    workspaces.release("run-1");
    expect(registry.resolve(token)).toBeNull();
    expect(existsSync(configPath)).toBe(false);
  });
});
