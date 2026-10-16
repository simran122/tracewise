import type { CSSProperties, ReactElement } from "react";
import { useSettings } from "../../shared/api/queries.js";
import { useRunEvents } from "../../shared/api/run-stream.js";
import { cx } from "../../shared/lib/cx.js";
import { clockTime } from "../../shared/lib/format.js";
import { Pill } from "../../shared/ui/Pill.js";
import { isLimited, latestUsage } from "./usage.js";

const WARN_AT = 0.8;

const Window = ({
  label,
  utilization,
}: {
  readonly label: string;
  readonly utilization: number;
}): ReactElement => {
  const percent = Math.round(utilization * 100);
  return (
    <span className="usage-window" title={`${label} window: ${percent}% used`}>
      <span className="usage-label">{label}</span>
      <span
        className={cx("usage-bar", utilization >= WARN_AT && "usage-bar-high")}
        role="meter"
        aria-label={`${label} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <i style={{ width: `${percent}%` } satisfies CSSProperties} />
      </span>
      <span className="usage-value">{percent}%</span>
    </span>
  );
};

/** Subscription usage from the run's latest reading, and when a limit lifts (PLAN §14 header). */
export const UsageMeter = ({ runId }: { readonly runId: string }): ReactElement | null => {
  const usage = latestUsage(useRunEvents(runId));
  const timeZone = useSettings().data?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!usage) return null;
  return (
    <div className="usage" aria-label="Claude usage">
      {usage.fiveHour ? <Window label="5h" utilization={usage.fiveHour.utilization} /> : null}
      {usage.sevenDay ? <Window label="7d" utilization={usage.sevenDay.utilization} /> : null}
      {isLimited(usage) ? (
        <Pill tone="warn" dot>
          Limited{usage.resetsAt ? ` until ${clockTime(usage.resetsAt, timeZone).slice(0, 5)}` : ""}
        </Pill>
      ) : null}
    </div>
  );
};
