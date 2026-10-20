import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RunPhase } from "../../shared/constants.js";
import { ValidationError } from "./errors.js";

const positiveInt = z.coerce.number().int().positive();

/** `maxToolCalls` is the live guard (counted while streaming); `timeoutMs` is wall-clock. */
const sessionLimitsSchema = z.strictObject({ maxToolCalls: positiveInt, timeoutMs: positiveInt });

const appConfigSchema = z.strictObject({
  claudeBin: z.string().min(1),
  homeDir: z.string().min(1),
  /** Where "Import from ~/.ssh" looks for key files. */
  sshDir: z.string().min(1),
  /** Tracewise's own repository: the target self-heal reads and fixes. */
  selfRepoPath: z.string().min(1),
  defaultModel: z.string().min(1),
  logLevel: z.enum(["debug", "info", "warn", "error"]),
  investigationConcurrency: positiveInt.max(4),
  structuredOutputRetries: z.coerce.number().int().min(0).max(3),
  /** Cross-check rounds after parallel investigations (PLAN §8a-bis). 0 disables. */
  crossCheckRounds: z.coerce.number().int().min(0).max(1),
  /** How many times one agent may ask its Lead during a run. */
  leadQuestionsPerAgent: z.coerce.number().int().min(0).max(10),
  port: z.coerce.number().int().min(1024).max(65535),
  /** Where the dashboard is reached in a browser (passkeys and OAuth redirects need this exact origin). */
  dashboardOrigin: z.url({ protocol: /^https?$/ }),
  /** Atlassian's remote MCP server: Tracewise's own read-only Jira login talks to it directly (PLAN §10 Jira). */
  atlassianMcpUrl: z.url({ protocol: /^https$/ }),
  /** How long one approval waits for a decision before it expires (denied). */
  approvalTimeoutMs: positiveInt,
  /** A finished run's Lead stays open this long after your last message (fast chat), then closes. */
  leadIdleMs: positiveInt,
  /** Pre-flight: how long one data source's connection test may take before triage. */
  sourceProbeTimeoutMs: positiveInt,
  /** Auto mode: how long "Can't reach …" waits before the run goes on without those sources. */
  sourceCheckAutoContinueMs: positiveInt,
  /** Evidence ledger: a repeat of the same data check within this window gets the earlier digest. */
  ledgerFreshMs: positiveInt,
  trustedDocDomains: z.array(z.string().min(3)).min(1),
  /** One answer to your chat message: as broad as a question can be (a report may take dozens of queries). */
  chatLimits: sessionLimitsSchema,
  sessionLimits: z.strictObject({
    triage: sessionLimitsSchema,
    repoInvestigation: sessionLimitsSchema,
    rcaSynthesis: sessionLimitsSchema,
    fix: sessionLimitsSchema,
  }),
  /**
   * Fix-phase time discipline: one Bash command may run at most `bashTimeoutMs` (Claude Code caps the timeout the
   * agent asks for), and after `softBudgetMs` per repo the session is asked to wrap up and report what's left.
   * `sessionLimits.fix.timeoutMs` stays the hard stop.
   */
  fixTime: z.strictObject({ bashTimeoutMs: positiveInt, softBudgetMs: positiveInt }),
});

export type SessionLimits = z.infer<typeof sessionLimitsSchema>;
export type AppConfig = Readonly<z.infer<typeof appConfigSchema>> & {
  readonly sessionLimits: Readonly<Record<RunPhase, SessionLimits>>;
};

const MINUTE = 60_000;

const DEFAULT_DOC_DOMAINS = [
  "github.com",
  "githubusercontent.com",
  "npmjs.com",
  "developer.mozilla.org",
  "stackoverflow.com",
  "nodejs.org",
  "react.dev",
  "angular.dev",
  "typescriptlang.org",
  "docs.python.org",
  "go.dev",
  "pkg.go.dev",
  "docs.oracle.com",
  "php.net",
  "mongodb.com",
  "postgresql.org",
  "redis.io",
  "docs.docker.com",
  "kubernetes.io",
  "developers.facebook.com",
];

/** Reads configuration from the environment once, at the composition root. */
export const loadAppConfig = (env: NodeJS.ProcessEnv): AppConfig => {
  const parsed = appConfigSchema.safeParse({
    claudeBin: env["DEBUG_AGENT_CLAUDE_BIN"] ?? "claude",
    homeDir: env["DEBUG_AGENT_HOME"] ?? join(homedir(), ".debug-agent"),
    sshDir: env["DEBUG_AGENT_SSH_DIR"] ?? join(homedir(), ".ssh"),
    // This file is src/server/core/config.ts, so the repo root is three levels up.
    selfRepoPath:
      env["DEBUG_AGENT_SELF_REPO"] ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../.."),
    defaultModel: env["DEBUG_AGENT_MODEL"] ?? "opus",
    logLevel: env["DEBUG_AGENT_LOG_LEVEL"] ?? "info",
    investigationConcurrency: env["DEBUG_AGENT_CONCURRENCY"] ?? 2,
    structuredOutputRetries: env["DEBUG_AGENT_OUTPUT_RETRIES"] ?? 2,
    crossCheckRounds: env["DEBUG_AGENT_CROSS_CHECK"] ?? 1,
    leadQuestionsPerAgent: env["DEBUG_AGENT_LEAD_QUESTIONS"] ?? 3,
    port: env["DEBUG_AGENT_PORT"] ?? 4317,
    dashboardOrigin: env["DEBUG_AGENT_ORIGIN"] ?? `http://localhost:${env["DEBUG_AGENT_PORT"] ?? "4317"}`,
    atlassianMcpUrl: env["DEBUG_AGENT_ATLASSIAN_MCP_URL"] ?? "https://mcp.atlassian.com/v2/mcp",
    approvalTimeoutMs: env["DEBUG_AGENT_APPROVAL_TIMEOUT_MS"] ?? 15 * MINUTE,
    leadIdleMs: env["DEBUG_AGENT_LEAD_IDLE_MS"] ?? 15 * MINUTE,
    sourceProbeTimeoutMs: env["DEBUG_AGENT_SOURCE_PROBE_TIMEOUT_MS"] ?? 8_000,
    sourceCheckAutoContinueMs: env["DEBUG_AGENT_SOURCE_CHECK_AUTO_MS"] ?? 2 * MINUTE,
    ledgerFreshMs: env["DEBUG_AGENT_LEDGER_FRESH_MS"] ?? 10 * MINUTE,
    trustedDocDomains:
      env["DEBUG_AGENT_DOC_DOMAINS"]
        ?.split(",")
        .map((d) => d.trim())
        .filter(Boolean) ?? DEFAULT_DOC_DOMAINS,
    /* Wall-clock limits include time spent waiting for your approvals. */
    chatLimits: { maxToolCalls: 80, timeoutMs: 30 * MINUTE },
    sessionLimits: {
      triage: { maxToolCalls: 40, timeoutMs: 30 * MINUTE },
      repoInvestigation: { maxToolCalls: 80, timeoutMs: 60 * MINUTE },
      rcaSynthesis: { maxToolCalls: 15, timeoutMs: 20 * MINUTE },
      // Edits plus the repo's own tests, lint and build.
      fix: { maxToolCalls: 120, timeoutMs: 60 * MINUTE },
    },
    fixTime: {
      bashTimeoutMs: env["DEBUG_AGENT_FIX_BASH_TIMEOUT_MS"] ?? 3 * MINUTE,
      softBudgetMs: env["DEBUG_AGENT_FIX_SOFT_BUDGET_MS"] ?? 15 * MINUTE,
    },
  });
  if (!parsed.success) throw new ValidationError(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
};
