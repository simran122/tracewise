import type { EffortLevel, RunMode } from "../../../shared/constants.js";

export const MODE_LABELS: Readonly<Record<RunMode, string>> = {
  manual: "Manual",
  auto: "Auto",
};

/** One line each (PLAN §9.6). */
export const MODE_HELP: Readonly<Record<RunMode, string>> = {
  manual: "Actions outside the read-only list wait for you.",
  auto: "Runs without asking; blocked actions stay blocked.",
};

export const EFFORT_LABELS: Readonly<Record<EffortLevel, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** Settings' "no level": the Claude CLI's own default. */
export const DEFAULT_EFFORT = "default";
