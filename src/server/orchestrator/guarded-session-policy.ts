import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRIAGE_AGENT_NAME } from "../../shared/constants.js";
import type { ClaudeCommandBuilder } from "../claude/session-spec.js";
import { dataToolName } from "../data/data-tools.js";
import { environmentProfile } from "../environment/environment-profile.js";
import type { SkillsForAgents } from "../skills/skill-catalog.js";
import { writeSkillPlugin } from "../skills/skill-plugin.js";
import type { PermissionSessionRegistry } from "../permissions/permission-sessions.js";
import {
  ALWAYS_DENIED_TOOLS,
  SECRET_DENY_RULES,
  type SessionPolicy,
  type SessionPolicyContext,
} from "./session-policy.js";

export interface BridgeLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

export interface GuardedPolicyOptions {
  readonly bridge: BridgeLaunch;
  /** `dbg-data`: forwards read-only data tool calls to the server (no secrets in it). */
  readonly dataBridge: BridgeLaunch;
  /** Base URL of the server's internal endpoints. */
  readonly internalUrl: string;
  /** Names of the server's data tools, granted to every agent. */
  readonly dataTools: () => readonly string[];
  /** The ones that run without asking: all but fix actions, which go through the permission chain each time. */
  readonly readOnlyDataTools: () => readonly string[];
  /** URL of the server's internal permission endpoint. */
  readonly permissionUrl: string;
  readonly trustedDocDomains: readonly string[];
  /** How long one approval may wait; the MCP tool timeout is set above it. */
  readonly approvalTimeoutMs: number;
  /** Approved skills per agent (PLAN §10c). */
  readonly skills: SkillsForAgents;
}

const BRIDGE_SERVER = "dbg-bridge";
export const APPROVE_TOOL = `mcp__${BRIDGE_SERVER}__approve`;
export const ASK_LEAD_TOOL = `mcp__${BRIDGE_SERVER}__ask_lead`;
export const CHECK_MESSAGES_TOOL = `mcp__${BRIDGE_SERVER}__check_lead_messages`;
export const RCA_REVISION_TOOL = `mcp__${BRIDGE_SERVER}__rca_propose_revision`;
const LEAD_TOOLS = [ASK_LEAD_TOOL, CHECK_MESSAGES_TOOL] as const;

/** Bridge tools by phase (lookup map): specialists ask the Lead and read its notes; a fix reads them between edits. */
const PHASE_BRIDGE_TOOLS: Readonly<
  Partial<Record<SessionPolicyContext["source"]["phase"], readonly string[]>>
> = {
  repoInvestigation: LEAD_TOOLS,
  fix: [CHECK_MESSAGES_TOOL],
};

/** The Lead answering you may propose an RCA revision; agents get their phase's bridge tools. */
const bridgeToolsFor = (context: SessionPolicyContext): readonly string[] =>
  context.answersUser ? [RCA_REVISION_TOOL] : (PHASE_BRIDGE_TOOLS[context.source.phase] ?? []);
const DATA_SERVER = "dbg-data";

/**
 * Private folder (0700) per lease (a run's own sessions, or a chat Lead beside it) for session MCP configs and
 * skill plugins. Paths stay short: macOS limits socket paths, and these files may later sit beside the secret
 * broker's socket (spike #3).
 */
export class RunWorkspaces {
  private readonly dirs = new Map<string, string>();

  dirFor(lease: string): string {
    const existing = this.dirs.get(lease);
    if (existing) return existing;
    const dir = mkdtempSync(join(tmpdir(), "dbg-"));
    this.dirs.set(lease, dir);
    return dir;
  }

  writeJson(lease: string, name: string, content: unknown): string {
    const path = join(this.dirFor(lease), name);
    writeFileSync(path, JSON.stringify(content), { mode: 0o600 });
    return path;
  }

  release(lease: string): void {
    const dir = this.dirs.get(lease);
    if (!dir) return;
    rmSync(dir, { recursive: true, force: true });
    this.dirs.delete(lease);
  }
}

/**
 * Server policy: every permission prompt goes through the app's chain via the approval bridge.
 * Claude Code's own deny rules and disallowed tools stay in place as a second layer.
 */
export class GuardedSessionPolicy implements SessionPolicy {
  private sessionCounter = 0;

  constructor(
    private readonly registry: PermissionSessionRegistry,
    private readonly workspaces: RunWorkspaces,
    private readonly options: GuardedPolicyOptions,
  ) {}

  apply(builder: ClaudeCommandBuilder, context: SessionPolicyContext): ClaudeCommandBuilder {
    const { run, source } = context;
    const { request } = run;
    const lease = context.lease ?? run.id;
    const token = this.registry.register(
      {
        runId: run.id,
        projectId: request.project.id,
        source,
        mode: request.mode,
        environment: environmentProfile(request.project, request.environment),
        repoPaths: request.project.repos.map((repo) => repo.localPath),
        cwd: builder.value.cwd,
        trustedDocDomains: this.options.trustedDocDomains,
        sandbox: request.sandbox,
      },
      lease,
    );
    this.sessionCounter += 1;
    const mcpConfig = this.workspaces.writeJson(lease, `mcp-${this.sessionCounter}.json`, {
      mcpServers: {
        [BRIDGE_SERVER]: {
          command: this.options.bridge.command,
          args: this.options.bridge.args,
          env: { DBG_PERMISSION_URL: this.options.permissionUrl, DBG_SESSION_TOKEN: token },
        },
        [DATA_SERVER]: {
          command: this.options.dataBridge.command,
          args: this.options.dataBridge.args,
          env: { DBG_INTERNAL_URL: this.options.internalUrl, DBG_SESSION_TOKEN: token },
        },
      },
    });
    const agent = builder.value.agent;
    const skills = agent ? this.options.skills.forAgent(agent) : [];
    const skillPlugins =
      skills.length > 0
        ? [
            writeSkillPlugin(
              join(this.workspaces.dirFor(lease), `plugins-${String(this.sessionCounter)}`),
              skills,
            ),
          ]
        : [];
    const dataTools = this.options.dataTools().map(dataToolName);
    const readOnlyDataTools = this.options.readOnlyDataTools().map(dataToolName);

    const bridgeTools = bridgeToolsFor(context);
    return builder
      .grantTools(bridgeTools, context.answersUser ? [] : [TRIAGE_AGENT_NAME])
      .grantTools(dataTools)
      .useSkillPlugins(skillPlugins)
      .permissions({
        mode: "manual",
        allowedTools: [...bridgeTools, ...readOnlyDataTools],
        disallowedTools: ALWAYS_DENIED_TOOLS,
        prompts: "host",
        promptTool: APPROVE_TOOL,
      })
      .deny(SECRET_DENY_RULES)
      .mcpConfigs([mcpConfig], true)
      .settingSources(["project"])
      .environment({ MCP_TOOL_TIMEOUT: String(this.options.approvalTimeoutMs + 60_000) })
      .sandbox(request.sandbox)
      .effort(request.effort);
  }

  fingerprint(builder: ClaudeCommandBuilder, context: SessionPolicyContext): string {
    const { request } = context.run;
    const agent = builder.value.agent;
    return JSON.stringify([
      builder.value,
      agent ? this.options.skills.forAgent(agent) : [],
      this.options.dataTools(),
      this.options.readOnlyDataTools(),
      this.options.trustedDocDomains,
      environmentProfile(request.project, request.environment),
      request.project.repos.map((repo) => repo.localPath),
      request.sandbox,
      request.effort,
    ]);
  }
}
