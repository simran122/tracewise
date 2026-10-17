import { SPECIALIST_NAMES, type SpecialistName, TRIAGE_AGENT_NAME } from "../../../shared/constants.js";
import type { IconName } from "../ui/icons.js";

export interface AgentMeta {
  readonly name: string;
  readonly icon: IconName;
  /** CSS custom property holding the agent colour. */
  readonly color: string;
}

const LEAD: AgentMeta = { name: "Lead", icon: "compass", color: "var(--a-lead)" };
const YOU: AgentMeta = { name: "You", icon: "user", color: "var(--fg-soft)" };

const SPECIALISTS: Readonly<Record<SpecialistName, AgentMeta>> = {
  "dbg-error-detective": { name: "Error Detective", icon: "bug", color: "var(--a-error)" },
  "dbg-api-debugger": { name: "API Debugger", icon: "plug", color: "var(--a-api)" },
  "dbg-frontend-debugger": { name: "Frontend Debugger", icon: "app-window", color: "var(--a-frontend)" },
  "dbg-database-debugger": { name: "Database Debugger", icon: "database", color: "var(--a-database)" },
  "dbg-performance-debugger": { name: "Performance Debugger", icon: "gauge", color: "var(--a-perf)" },
  "dbg-test-debugger": { name: "Test Debugger", icon: "flask-conical", color: "var(--a-test)" },
  "dbg-build-debugger": { name: "Build Debugger", icon: "wrench", color: "var(--a-build)" },
  "dbg-infra-debugger": { name: "Infra Debugger", icon: "server", color: "var(--a-infra)" },
  "dbg-debugger": { name: "Generalist", icon: "search", color: "var(--a-general)" },
};

const BY_AGENT: Readonly<Record<string, AgentMeta>> = {
  ...SPECIALISTS,
  [TRIAGE_AGENT_NAME]: LEAD,
  lead: LEAD,
  you: YOU,
};

export const leadAgent = LEAD;
export const userAgent = YOU;

export const agentMeta = (agent: string): AgentMeta =>
  BY_AGENT[agent] ?? { ...SPECIALISTS["dbg-debugger"], name: agent };

export const specialistOptions: readonly { readonly value: SpecialistName; readonly meta: AgentMeta }[] =
  SPECIALIST_NAMES.map((value) => ({ value, meta: SPECIALISTS[value] }));
