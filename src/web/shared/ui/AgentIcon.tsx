import type { CSSProperties, ReactElement } from "react";
import type { AgentMeta } from "../lib/agents.js";
import { cx } from "../lib/cx.js";
import type { Tone } from "../lib/status.js";
import { Icon } from "./Icon.js";

export interface AgentIconProps {
  readonly agent: AgentMeta;
  readonly size?: number;
  readonly status?: Tone | undefined;
  readonly working?: boolean;
  /** Announce the agent name (when no visible name sits next to it). */
  readonly labelled?: boolean;
}

/** Classic role line icon in the agent's colour, no background (your rule). Optional status dot. */
export const AgentIcon = ({
  agent,
  size = 22,
  status,
  working = false,
  labelled = false,
}: AgentIconProps): ReactElement => (
  <span
    className={cx("agent-icon", working && "agent-icon-working")}
    style={{ color: agent.color, width: size, height: size } satisfies CSSProperties}
    title={agent.name}
  >
    <Icon name={agent.icon} size={size} {...(labelled ? { label: agent.name } : {})} />
    {status ? <span className={cx("agent-icon-status", `tone-${status}`)} aria-hidden="true" /> : null}
  </span>
);
