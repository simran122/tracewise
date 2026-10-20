import type { ReactElement } from "react";
import { timeAgo } from "../lib/format.js";
import { useNow } from "../lib/now.js";

/** "3 min ago" that keeps up: every relative time on the page moves with the tab's one clock. */
export const TimeAgo = ({ iso }: { readonly iso: string }): ReactElement => {
  const now = useNow();
  return <>{timeAgo(iso, new Date(now))}</>;
};
