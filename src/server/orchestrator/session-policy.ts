import { CHROME_DENIED_TOOLS } from "../browser/browser-policy.js";
import type { ClaudeCommandBuilder } from "../claude/session-spec.js";
import type { EventSource } from "../domain/run/run-events.js";
import type { Run } from "../domain/run/run.js";

export interface SessionPolicyContext {
  readonly run: Run;
  readonly source: EventSource;
  /**
   * Who owns the session's token and files, freed together: the run's own sessions by default (when the run ends),
   * or a chat Lead kept open beside the run (when it closes), so neither can free the other's.
   */
  readonly lease?: string;
  /** The Lead answering the user (chat): it may propose an RCA revision (`rca_propose_revision`). */
  readonly answersUser?: boolean;
}

/**
 * Strategy: decides permissions, tools and isolation for one Claude Code session.
 * `ReadOnlyInvestigationPolicy` (CLI, no server) and `GuardedSessionPolicy` (server, approvals) implement it.
 */
export interface SessionPolicy {
  apply(builder: ClaudeCommandBuilder, context: SessionPolicyContext): ClaudeCommandBuilder;
  /**
   * What `apply` would give a session started now (its spec, tools, skills, repos), as a string to compare: a
   * session kept open is replaced when it changes. Issues no token and writes nothing.
   */
  fingerprint(builder: ClaudeCommandBuilder, context: SessionPolicyContext): string;
}

/** Read-only investigation tools that never need approval (CLI policy). */
export const READ_ONLY_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "ToolSearch",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git diff:*)",
  "Bash(git blame:*)",
  "Bash(git status:*)",
  "Bash(ls:*)",
  "Bash(wc:*)",
  "WebSearch",
] as const;

/**
 * Always denied by Claude Code itself, before our chain is even asked (defence in depth for PLAN §9.2):
 * remote access, raw network tools, secret stores, environment dumps, debuggers.
 */
export const ALWAYS_DENIED_TOOLS = [
  "Bash(curl:*)",
  "Bash(wget:*)",
  "Bash(ssh:*)",
  "Bash(scp:*)",
  "Bash(sftp:*)",
  "Bash(rsync:*)",
  "Bash(security:*)",
  "Bash(env:*)",
  "Bash(printenv:*)",
  "Bash(lldb:*)",
  "Bash(dtrace:*)",
  ...CHROME_DENIED_TOOLS,
] as const;

/**
 * Claude Code permission deny rules (passed via --settings). They also cover actions Claude Code would
 * otherwise auto-approve without asking our chain, such as reads it considers safe.
 */
export const SECRET_DENY_RULES = [
  "Read(~/.ssh/**)",
  "Read(~/.debug-agent/**)",
  "Read(~/.aws/**)",
  "Read(~/.kube/**)",
  "Read(~/.docker/config.json)",
  "Read(~/Library/Keychains/**)",
  "Read(~/.netrc)",
  "Read(~/.npmrc)",
  "Read(~/.claude.json)",
  "Read(**/.env)",
  "Read(**/.env.*)",
  "Read(**/*.pem)",
  "Read(**/*.key)",
  "Edit(~/.ssh/**)",
  "Edit(~/.debug-agent/**)",
] as const;

const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"] as const;

/** CLI policy (no server, no approvals): investigation only, anything outside the allowlist is denied silently. */
export class ReadOnlyInvestigationPolicy implements SessionPolicy {
  apply(builder: ClaudeCommandBuilder, context: SessionPolicyContext): ClaudeCommandBuilder {
    return builder
      .permissions({
        mode: "manual",
        allowedTools: READ_ONLY_TOOLS,
        disallowedTools: [...ALWAYS_DENIED_TOOLS, "WebFetch", ...WRITE_TOOLS],
        prompts: "none",
      })
      .deny(SECRET_DENY_RULES)
      .settingSources(["project"])
      .mcpConfigs([], true)
      .sandbox(context.run.request.sandbox)
      .effort(context.run.request.effort);
  }

  fingerprint(builder: ClaudeCommandBuilder, context: SessionPolicyContext): string {
    const { request } = context.run;
    return JSON.stringify([builder.value, request.sandbox, request.effort]);
  }
}
