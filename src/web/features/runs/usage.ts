import type { RunEventDto, StoredRunEvent } from "../../../shared/schemas/events.js";

export type UsageEvent = Extract<RunEventDto, { type: "usage" }>;

/** The newest usage reading of the run (Claude reports it as sessions go). O(n) from the end. */
export const latestUsage = (events: readonly StoredRunEvent[]): UsageEvent | null => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]?.event;
    if (event?.type === "usage") return event;
  }
  return null;
};

/** Claude reports "allowed" while under the limit; anything else means the run is being held back. */
export const isLimited = (usage: UsageEvent): boolean => usage.status !== "allowed";
