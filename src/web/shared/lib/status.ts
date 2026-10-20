import type { IconName } from "../ui/icons.js";
import type { RunStatusDto } from "../../../shared/schemas/events.js";

export type Tone = "neutral" | "run" | "warn" | "ok" | "err";

export interface StatusMeta {
  readonly label: string;
  readonly tone: Tone;
  /** Still doing work (shows a pulse). */
  readonly active: boolean;
  /** Waiting on you. */
  readonly needsYou: boolean;
}

export const RUN_STATUS: Readonly<Record<RunStatusDto, StatusMeta>> = {
  queued: { label: "Queued", tone: "neutral", active: true, needsYou: false },
  awaitingSandboxChoice: { label: "Sandbox?", tone: "warn", active: false, needsYou: true },
  awaitingSourceCheck: { label: "Can't reach", tone: "warn", active: false, needsYou: true },
  triage: { label: "Triage", tone: "run", active: true, needsYou: false },
  repoInvestigation: { label: "Investigating", tone: "run", active: true, needsYou: false },
  rcaSynthesis: { label: "Writing RCA", tone: "run", active: true, needsYou: false },
  fixing: { label: "Fixing", tone: "run", active: true, needsYou: false },
  awaitingApproval: { label: "Needs approval", tone: "warn", active: false, needsYou: true },
  awaitingUserReply: { label: "Waiting for you", tone: "warn", active: false, needsYou: true },
  pausedForUsageLimit: { label: "Paused (usage limit)", tone: "warn", active: false, needsYou: false },
  succeeded: { label: "RCA ready", tone: "ok", active: false, needsYou: false },
  failed: { label: "Failed", tone: "err", active: false, needsYou: false },
  stopped: { label: "Stopped", tone: "neutral", active: false, needsYou: false },
  timedOut: { label: "Timed out", tone: "err", active: false, needsYou: false },
};

export const isLive = (status: RunStatusDto): boolean =>
  RUN_STATUS[status].active || RUN_STATUS[status].needsYou;

/** Where the run is in Triage → Repos → RCA. */
export const PHASE_STEPS = [
  { key: "triage", label: "Triage" },
  { key: "repoInvestigation", label: "Repos" },
  { key: "rcaSynthesis", label: "RCA" },
] as const;

const PHASE_INDEX: Readonly<Partial<Record<RunStatusDto, number>>> = {
  queued: -1,
  awaitingSandboxChoice: -1,
  awaitingSourceCheck: -1,
  triage: 0,
  repoInvestigation: 1,
  rcaSynthesis: 2,
  succeeded: 3,
};

export const phaseIndex = (status: RunStatusDto, lastActivePhase: number): number =>
  PHASE_INDEX[status] ?? lastActivePhase;

export const CONFIDENCE_TONE: Readonly<Record<"high" | "medium" | "low", Tone>> = {
  high: "ok",
  medium: "warn",
  low: "err",
};

export const SEVERITY_TONE: Readonly<Record<"sev1" | "sev2" | "sev3" | "sev4", Tone>> = {
  sev1: "err",
  sev2: "err",
  sev3: "warn",
  sev4: "neutral",
};

export const FIX_STATUS_TONE: Readonly<Record<"proposed" | "applied" | "partial" | "none", Tone>> = {
  proposed: "neutral",
  applied: "ok",
  partial: "warn",
  none: "neutral",
};

/** The independent check of an RCA's root cause; "unchecked" for RCAs it never ran on. */
export type RcaVerdictState = "verified" | "refuted" | "unchecked";

export const RCA_VERDICT: Readonly<
  Record<RcaVerdictState, { readonly label: string; readonly tone: Tone; readonly icon: IconName }>
> = {
  verified: { label: "Verified", tone: "ok", icon: "shield-check" },
  refuted: { label: "Unconfirmed", tone: "warn", icon: "shield-alert" },
  unchecked: { label: "Not checked", tone: "neutral", icon: "shield-question" },
};
