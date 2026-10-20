const RELATIVE_STEPS: readonly {
  readonly limit: number;
  readonly unit: Intl.RelativeTimeFormatUnit;
  readonly ms: number;
}[] = [
  { limit: 60_000, unit: "second", ms: 1000 },
  { limit: 3_600_000, unit: "minute", ms: 60_000 },
  { limit: 86_400_000, unit: "hour", ms: 3_600_000 },
  { limit: 604_800_000, unit: "day", ms: 86_400_000 },
];

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "narrow" });

/** "3 min ago" for recent instants, a short date after a week. */
export const timeAgo = (iso: string, now: Date = new Date()): string => {
  const at = new Date(iso);
  const diff = at.getTime() - now.getTime();
  const step = RELATIVE_STEPS.find((s) => Math.abs(diff) < s.limit);
  if (!step) return at.toLocaleDateString("en", { month: "short", day: "numeric" });
  return relative.format(Math.round(diff / step.ms), step.unit);
};

/** Clock time in the user's chosen zone (Settings → time zone). */
export const clockTime = (iso: string, timeZone: string): string =>
  new Date(iso).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone,
  });

/** "14:05" in the user's zone. */
export const hourMinute = (iso: string, timeZone: string): string =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone });

export const dateTime = (iso: string, timeZone: string): string =>
  new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone });

export const duration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

/** The zone's long name, for a one-time label such as a timeline heading ("India Standard Time"). */
export const zoneName = (timeZone: string, at: Date = new Date()): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "long" })
    .formatToParts(at)
    .find((part) => part.type === "timeZoneName")?.value ?? timeZone;

/** "Sun 18 Oct" in the user's zone. */
export const dayLabel = (iso: string, timeZone: string): string =>
  new Date(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone });

/** The time between two events, coarse: "10s", "25m", "2h 5m". */
export const gap = (ms: number): string => {
  const seconds = Math.round(Math.abs(ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
