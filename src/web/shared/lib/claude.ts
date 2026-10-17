import type { ClaudeAuthState } from "../../../shared/schemas/claude.js";
import type { IconName } from "../ui/icons.js";

export interface ClaudeStateView {
  readonly icon: IconName;
  /** Short label for the rail chip and Settings. */
  readonly label: string;
  readonly tone: "ok" | "warn" | "err";
}

/** How each Claude Code sign-in state looks (lookup map). */
export const CLAUDE_STATE_VIEW: Readonly<Record<ClaudeAuthState, ClaudeStateView>> = {
  connected: { icon: "circle-check", label: "Claude signed in", tone: "ok" },
  signedOut: { icon: "triangle-alert", label: "Claude signed out", tone: "warn" },
  notSubscription: { icon: "triangle-alert", label: "Claude not on your plan", tone: "warn" },
  unavailable: { icon: "circle-x", label: "Claude unavailable", tone: "err" },
};
