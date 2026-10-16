import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactElement, type ReactNode, useEffect, useRef } from "react";
import { cx } from "../lib/cx.js";

export interface VirtualListProps<T> {
  readonly items: readonly T[];
  readonly getKey: (item: T) => string;
  readonly renderItem: (item: T) => ReactNode;
  readonly estimateSize?: number;
  readonly className?: string;
  readonly label: string;
  /** Chat-style: stay pinned to the newest item while the reader is at the bottom. */
  readonly followOutput?: boolean;
  readonly gap?: number;
}

const NEAR_BOTTOM_PX = 120;

/** Scroll container that only renders visible rows; rows are measured, so heights can vary. */
export const VirtualList = <T,>({
  items,
  getKey,
  renderItem,
  estimateSize = 64,
  className,
  label,
  followOutput = false,
  gap = 0,
}: VirtualListProps<T>): ReactElement => {
  "use no memo"; // TanStack Virtual returns fresh functions each render; the compiler must not memoize around them.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  // Known and intended: the compiler skips this component (see "use no memo" above).
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => {
      const item = items[index];
      return item === undefined ? index : getKey(item);
    },
    overscan: 6,
    gap,
  });

  useEffect(() => {
    if (followOutput && pinned.current && items.length > 0)
      virtualizer.scrollToIndex(items.length - 1, { align: "end" });
  }, [followOutput, items.length, virtualizer]);

  return (
    <div
      ref={scrollRef}
      className={cx("virtual-scroll", className)}
      role="region"
      aria-label={label}
      // Scrollable regions must be reachable by keyboard.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
      }}
    >
      <div className="virtual-inner" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((row) => {
          const item = items[row.index];
          if (item === undefined) return null;
          return (
            <div
              key={row.key}
              ref={virtualizer.measureElement}
              data-index={row.index}
              className="virtual-row"
              style={{ transform: `translateY(${row.start}px)` }}
            >
              {renderItem(item)}
            </div>
          );
        })}
      </div>
    </div>
  );
};
