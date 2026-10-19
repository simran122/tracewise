/** The product name, shown in the dashboard, the Touch ID prompt and the server's messages. */
export const APP_NAME = "Tracewise";

/** Specialist agent names. `dbg-` prefix avoids collisions with the user's own ~/.claude/agents. */
export const SPECIALIST_NAMES = [
  "dbg-error-detective",
  "dbg-api-debugger",
  "dbg-frontend-debugger",
  "dbg-database-debugger",
  "dbg-performance-debugger",
  "dbg-test-debugger",
  "dbg-build-debugger",
  "dbg-infra-debugger",
  "dbg-debugger",
] as const;

export type SpecialistName = (typeof SPECIALIST_NAMES)[number];

export const TRIAGE_AGENT_NAME = "dbg-triage";

/** `fix`: after the RCA, each repo's specialist applies its fix (PLAN §10d, code fixes). */
export const RUN_PHASES = ["triage", "repoInvestigation", "rcaSynthesis", "fix"] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

export const ENVIRONMENT_KINDS = ["local", "dev", "staging", "production"] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];

/**
 * manual: everything outside the read-only list asks you · auto: those run without asking (PLAN §9.6).
 * Hard blocks (production writes, secrets, Jira writes, destructive commands) are denied in both.
 */
export const RUN_MODES = ["manual", "auto"] as const;
export type RunMode = (typeof RUN_MODES)[number];

/** `claude --effort` levels (PLAN §9.7). No level: the CLI's own default. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export const TEXT_LIMITS = {
  evidenceExcerpt: 2000,
  toolResultSummary: 400,
  freeText: 4000,
} as const;

/** What started a run. */
export const TRIGGER_KINDS = ["cli", "dashboard", "jira", "slack"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** The built-in project self-heal runs against: Tracewise's own repository. */
export const SELF_HEAL_PROJECT_ID = "tracewise-self";

/**
 * The Jira statuses a run started from a ticket drafts a move to (PLAN §10 Jira); you approve each move. A workflow
 * without that transition fails the draft with the reason when it's sent.
 */
export const JIRA_STATUS_ON_RUN_START = "In Progress";
export const JIRA_STATUS_ON_RUN_SUCCESS = "In Review";
