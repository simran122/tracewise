import type { ReactElement } from "react";
import { SKILL_AGENTS, type SkillAgents } from "../../../shared/schemas/skills.js";
import { agentMeta } from "../../shared/lib/agents.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { FieldFrame } from "../../shared/ui/Field.js";
import { MultiSelect } from "../../shared/ui/MultiSelect.js";
import type { SelectOption } from "../../shared/ui/Select.js";

type AgentChoice = "all" | (typeof SKILL_AGENTS)[number];

const OPTIONS: readonly SelectOption<AgentChoice>[] = [
  { value: "all", label: "All agents" },
  ...SKILL_AGENTS.map((agent) => ({
    value: agent,
    label: agentMeta(agent).name,
    icon: <AgentIcon agent={agentMeta(agent)} size={16} />,
  })),
];

export const agentsLabel = (agents: SkillAgents): string =>
  agents === "all"
    ? "All agents"
    : agents.length === 1
      ? agentMeta(agents[0] ?? "").name
      : `${String(agents.length)} agents`;

/**
 * Which agents get a skill, picked from one dropdown: "All agents", or any of the Lead and the specialists.
 * Picking an agent replaces "All agents"; picking "All agents" (or clearing every agent) goes back to it.
 */
export const AgentPicker = ({
  value,
  onChange,
}: {
  readonly value: SkillAgents;
  readonly onChange: (value: SkillAgents) => void;
}): ReactElement => (
  <FieldFrame label="Agents">
    {({ id }) => (
      <MultiSelect<AgentChoice>
        id={id}
        options={OPTIONS}
        values={value === "all" ? ["all"] : value}
        summary={agentsLabel(value)}
        onChange={(next) => {
          const pickedAll = next.includes("all") && value !== "all";
          const agents = next.filter((choice): choice is (typeof SKILL_AGENTS)[number] => choice !== "all");
          onChange(pickedAll || agents.length === 0 ? "all" : agents);
        }}
      />
    )}
  </FieldFrame>
);
