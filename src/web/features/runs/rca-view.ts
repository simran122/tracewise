import type { RunDetail } from "../../../shared/schemas/api.js";
import type { RcaReport } from "../../../shared/schemas/rca.js";
import { clockTime, dayLabel, gap } from "../../shared/lib/format.js";
import type { RcaVerdictState } from "../../shared/lib/status.js";

/** An exact instant with its offset: a date alone or prose isn't one. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/u;

/** When the problem started: an exact instant, the agent's words, or nothing. */
export type ImpactStart =
  { readonly kind: "instant"; readonly at: string } | { readonly kind: "text"; readonly text: string } | null;

/**
 * `impact.since` is the agent's text. Only an exact instant is shown as a time: run 97dbc07c wrote "Unknown; first
 * seen 2026-10-20 (…)", which the browser's lenient date parser read as midnight ("Since 20 Oct 2026, 00:00").
 */
export const impactStart = (since: string | undefined): ImpactStart => {
  const value = since?.trim();
  if (!value) return null;
  return ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value))
    ? { kind: "instant", at: value }
    : { kind: "text", text: value };
};

export interface TimelineRow {
  readonly key: string;
  /** Clock time in the user's zone; the agent's raw text when it isn't a date; null when there's none. */
  readonly time: string | null;
  /** The instant as written, for the hover title. */
  readonly at: string | null;
  /** "+25m" since the previous dated event. */
  readonly gap: string | null;
  /** Set on the first event of each day. */
  readonly day: string | null;
  readonly event: string;
}

/** The RCA timeline on one clock (the user's zone): the date once per day, the gap since the previous event. */
export const timelineRows = (timeline: RcaReport["timeline"], timeZone: string): TimelineRow[] => {
  let previous: number | null = null;
  let previousDay: string | null = null;
  return timeline.map((entry, index) => {
    // Only an exact instant goes on the clock: a date alone ("2026-10-20") isn't midnight in any zone.
    const ms = entry.at && ISO_INSTANT.test(entry.at) ? Date.parse(entry.at) : Number.NaN;
    if (Number.isNaN(ms)) {
      return {
        key: `${index}`,
        time: entry.at ?? null,
        at: entry.at ?? null,
        gap: null,
        day: null,
        event: entry.event,
      };
    }
    const iso = new Date(ms).toISOString();
    const day = dayLabel(iso, timeZone);
    const row: TimelineRow = {
      key: `${index}`,
      time: clockTime(iso, timeZone),
      at: entry.at ?? null,
      gap: previous === null ? null : `+${gap(ms - previous)}`,
      day: day === previousDay ? null : day,
      event: entry.event,
    };
    previous = ms;
    previousDay = day;
    return row;
  });
};

export const verdictState = (rca: RcaReport): RcaVerdictState =>
  rca.verification ? (rca.verification.verified ? "verified" : "refuted") : "unchecked";

/** Repositories the RCA touches: those investigated, then any the fix changes. First occurrence wins. */
export const rcaRepoIds = (run: RunDetail): string[] => [
  ...new Set([
    ...run.investigations.map((inv) => inv.repoId),
    ...(run.rca?.fix.changes.map((change) => change.repoId) ?? []),
  ]),
];

/** How many evidence items the RCA tab shows before pointing at the Evidence tab. */
export const KEY_EVIDENCE = 3;
