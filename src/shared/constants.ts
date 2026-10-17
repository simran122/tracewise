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

export const RUN_PHASES = ["triage", "repoInvestigation", "rcaSynthesis"] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

export const ENVIRONMENT_KINDS = ["local", "dev", "staging", "production"] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];

/** investigate: read-only · approve: everything outside the read-only list asks · autoEdits: repo edits auto-accepted. */
export const RUN_MODES = ["investigate", "approve", "autoEdits"] as const;
export type RunMode = (typeof RUN_MODES)[number];

export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export const TEXT_LIMITS = {
  evidenceExcerpt: 2000,
  toolResultSummary: 400,
  freeText: 4000,
} as const;

/** What started a run. */
export const TRIGGER_KINDS = ["cli", "dashboard", "jira", "pipeline", "slack"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];
