import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeAgo } from "../ui/TimeAgo.js";
import { NOW_TICK_MS, type PageVisibility, TickingClock } from "./now.js";

/** A page whose visibility the test flips. */
class FakePage implements PageVisibility {
  hidden = false;
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.delete(listener);
  }
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of this.listeners) listener();
  }
  get listening(): number {
    return this.listeners.size;
  }
}

describe("TickingClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs one timer for every subscriber, ticking every 30 s", () => {
    const page = new FakePage();
    const clock = new TickingClock(page, NOW_TICK_MS);
    const a = vi.fn();
    const b = vi.fn();
    const offA = clock.subscribe(a);
    const offB = clock.subscribe(b);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(NOW_TICK_MS);
    expect(clock.get()).toBe(Date.parse("2026-10-20T10:00:30.000Z"));
    expect(b).toHaveBeenCalledTimes(1);

    offA();
    expect(vi.getTimerCount()).toBe(1);
    offB();
    expect(vi.getTimerCount()).toBe(0);
    expect(page.listening).toBe(0);
  });

  it("pauses while the tab is hidden and reads the time at once when it's back", () => {
    const page = new FakePage();
    const clock = new TickingClock(page, NOW_TICK_MS);
    const listener = vi.fn();
    clock.subscribe(listener);
    listener.mockClear();

    page.setHidden(true);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5 * 60_000);
    expect(listener).not.toHaveBeenCalled();

    page.setHidden(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(clock.get()).toBe(Date.parse("2026-10-20T10:05:00.000Z"));
    expect(vi.getTimerCount()).toBe(1);
  });

  it("starts paused in a hidden tab", () => {
    const page = new FakePage();
    page.hidden = true;
    new TickingClock(page, NOW_TICK_MS).subscribe(vi.fn());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("TimeAgo", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T10:00:14.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("moves on by itself (run 97dbc07c's list froze at '14s ago')", () => {
    render(
      <ul>
        <li>
          <TimeAgo iso="2026-10-20T10:00:00.000Z" />
        </li>
        <li>
          <TimeAgo iso="2026-10-20T09:59:00.000Z" />
        </li>
      </ul>,
    );
    expect(screen.getByText("14s ago")).toBeInTheDocument();
    // Two rows, one timer.
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(2 * NOW_TICK_MS);
    });
    expect(screen.queryByText("14s ago")).toBeNull();
    expect(screen.getByText("1m ago")).toBeInTheDocument();
    expect(screen.getByText("2m ago")).toBeInTheDocument();
  });
});
