import { useSyncExternalStore } from "react";

/** How often relative times ("3 min ago") move on. */
export const NOW_TICK_MS = 30_000;

/** The page's visibility, as the clock needs it (the document; a fake in tests). */
export interface PageVisibility {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/**
 * One clock per tab for every relative time (run 97dbc07c's list froze at "14s ago"): a single interval, running
 * only while something shows a relative time and the tab is visible. A tab that comes back reads the time at once.
 */
export class TickingClock {
  private readonly listeners = new Set<() => void>();
  private now = Date.now();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly page: PageVisibility,
    private readonly tickMs: number,
  ) {}

  get = (): number => this.now;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.page.addEventListener("visibilitychange", this.sync);
      this.sync();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.page.removeEventListener("visibilitychange", this.sync);
      this.stop();
    };
  };

  /** Hidden: no timer. Visible: the time now, then a tick every `tickMs`. */
  private readonly sync = (): void => {
    if (this.page.hidden) {
      this.stop();
      return;
    }
    this.tick();
    this.timer ??= setInterval(this.tick, this.tickMs);
  };

  private readonly tick = (): void => {
    this.now = Date.now();
    for (const listener of this.listeners) listener();
  };

  private stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The tab's clock (one per tab, shared by every relative time on the page). */
export const tabClock = new TickingClock(document, NOW_TICK_MS);

/** Now, in ms: re-renders the caller when the tab's clock ticks. */
export const useNow = (clock: TickingClock = tabClock): number =>
  useSyncExternalStore(clock.subscribe, clock.get, clock.get);
