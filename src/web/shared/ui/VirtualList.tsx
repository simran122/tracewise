import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactElement, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../lib/cx.js";
import { Icon } from "./Icon.js";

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
  /** Only your scrolling changes this; new or growing rows never do. */
  const [atBottom, setAtBottom] = useState(true);
  /** Rows you've seen: the rest are counted on the "new" button while you read further up. */
  const [seen, setSeen] = useState(items.length);
  if (atBottom && seen !== items.length) setSeen(items.length);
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
    // Chat: a row at the bottom measured late keeps the end pinned.
    anchorTo: followOutput ? "end" : "start",
    // Row positions and the list height are written to the DOM by the virtualizer the moment a row is measured
    // (also when the ResizeObserver measures it just before paint), instead of waiting for a React re-render that
    // lands after paint: a row is never painted at its estimated height on top of the next one.
    directDomUpdates: true,
  });

  /**
   * Always through the virtualizer, never a raw `scrollTop` write: TanStack Virtual takes any other scroll for yours
   * and doesn't measure rows that mount during it, so a new row was painted at its estimate for a frame (a tall card
   * on top of the next row: the flicker). A virtualizer scroll command keeps measuring.
   */
  const scrollToEnd = (): void => {
    virtualizer.scrollToEnd();
  };
  // Jump to the end only when a new message is appended (or follow turns on), while you're at the bottom. Streaming
  // growth of the last row is held at the bottom by `anchorTo: "end"`; re-scrolling on every re-measure (totalSize)
  // fought that anchor and bounced the view up ~60px when a tall row (card, table) measured shorter than its estimate.
  const lastCount = useRef(items.length);
  useLayoutEffect(() => {
    const appended = items.length > lastCount.current;
    lastCount.current = items.length;
    if (followOutput && atBottom && items.length > 0 && appended && !virtualizer.isAtEnd()) {
      virtualizer.scrollToEnd();
    }
  }, [followOutput, atBottom, items.length, virtualizer]);
  const unseen = followOutput ? items.length - seen : 0;

  return (
    <>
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
          const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
          if (bottom !== atBottom) setAtBottom(bottom);
        }}
      >
        {/* Its height and the rows' positions belong to the virtualizer (`directDomUpdates`). */}
        <div className="virtual-inner" ref={virtualizer.containerRef}>
          {virtualizer.getVirtualItems().map((row) => {
            const item = items[row.index];
            if (item === undefined) return null;
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={row.index}
                className="virtual-row"
              >
                {renderItem(item)}
              </div>
            );
          })}
        </div>
      </div>
      {unseen > 0 ? (
        <button type="button" className="jump-latest" onClick={scrollToEnd}>
          <Icon name="arrow-down" size={14} />
          {unseen === 1 ? "1 new" : `${String(unseen)} new`}
        </button>
      ) : null}
    </>
  );
};
