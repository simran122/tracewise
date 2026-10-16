import type { ReactElement, ReactNode } from "react";
import { cx } from "../lib/cx.js";
import { RUN_STATUS, type Tone } from "../lib/status.js";
import type { RunStatusDto } from "../../../shared/schemas/events.js";

export interface PillProps {
  readonly tone?: Tone;
  readonly dot?: boolean;
  readonly children: ReactNode;
}

export const Pill = ({ tone = "neutral", dot = false, children }: PillProps): ReactElement => (
  <span className={cx("pill", `tone-${tone}`)}>
    {dot ? <span className="pill-dot" aria-hidden="true" /> : null}
    {children}
  </span>
);

export const StatusPill = ({ status }: { readonly status: RunStatusDto }): ReactElement => (
  <Pill tone={RUN_STATUS[status].tone} dot>
    {RUN_STATUS[status].label}
  </Pill>
);
