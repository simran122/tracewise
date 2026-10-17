import type { ReactElement } from "react";
import { SKILL_AGENTS, type SkillAgents } from "../../../shared/schemas/skills.js";
import { agentMeta } from "../../shared/lib/agents.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { SegmentedControl } from "../../shared/ui/SegmentedControl.js";
import { Switch } from "../../shared/ui/Switch.js";

type Scope = "all" | "some";

/** "All agents" or the ones you switch on (the Lead and each specialist). */
export const AgentPicker = ({
  value,
  onChange,
}: {
  readonly value: SkillAgents;
  readonly onChange: (value: SkillAgents) => void;
}): ReactElement => {
  const chosen = value === "all" ? [] : value;
  const toggle = (agent: (typeof SKILL_AGENTS)[number], on: boolean): void => {
    const next = on ? [...chosen, agent] : chosen.filter((a) => a !== agent);
    // At least one agent: switching the last one off goes back to every agent.
    onChange(next.length > 0 ? next : "all");
  };
  return (
    <div className="stack agent-picker">
      <SegmentedControl<Scope>
        label="Agents that get this skill"
        options={[
          { value: "all", label: "All agents" },
          { value: "some", label: "Choose agents" },
        ]}
        value={value === "all" ? "all" : "some"}
        onChange={(scope) => {
          onChange(scope === "all" ? "all" : ["dbg-triage"]);
        }}
      />
      {value === "all" ? null : (
        <ul className="agent-picker-list">
          {SKILL_AGENTS.map((agent) => (
            <li key={agent} className="row">
              <Switch
                label={agentMeta(agent).name}
                checked={chosen.includes(agent)}
                onChange={(on) => {
                  toggle(agent, on);
                }}
              />
              <AgentIcon agent={agentMeta(agent)} size={16} />
              <span aria-hidden="true">{agentMeta(agent).name}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export const agentsLabel = (agents: SkillAgents): string =>
  agents === "all"
    ? "All agents"
    : agents.length === 1
      ? agentMeta(agents[0] ?? "").name
      : `${String(agents.length)} agents`;
