import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useState,
} from "react";
import { Store, useStore } from "../../shared/lib/store.js";

/** The default message width is also the narrowest; drag the handle to widen the chat up to the whole pane. */
export const CHAT_MIN_WIDTH = 760;
const STEP = 40;
const KEY = "debug-agent.chat-width";

const read = (): number => {
  try {
    const saved = Number(localStorage.getItem(KEY));
    return Number.isFinite(saved) && saved >= CHAT_MIN_WIDTH ? saved : CHAT_MIN_WIDTH;
  } catch {
    return CHAT_MIN_WIDTH;
  }
};

/** Remembered on this browser for every run. */
export const chatWidth = new Store<number>(read());

const save = (width: number): void => {
  chatWidth.set(width);
  try {
    localStorage.setItem(KEY, String(Math.round(width)));
  } catch {
    // Storage blocked: the width still applies for this session.
  }
};

export const useChatWidth = (): number => useStore(chatWidth);

/** Keys → new width (lookup map). */
const KEYS: Readonly<Record<string, (width: number, max: number) => number>> = {
  ArrowRight: (w) => w + STEP,
  ArrowLeft: (w) => w - STEP,
  Home: () => CHAT_MIN_WIDTH,
  End: (_w, max) => max,
};

/**
 * WAI-ARIA window splitter on the right edge of the messages: drag, or focus it and use ←/→ (Home: narrowest,
 * End: widest). Double-click goes back to the default.
 */
export const ChatWidthHandle = ({
  area,
}: {
  /** The message area the width is measured in (its rows are padded by --gutter on both sides). */
  readonly area: RefObject<HTMLElement | null>;
}): ReactElement | null => {
  const width = useChatWidth();
  const [dragging, setDragging] = useState(false);
  const [box, setBox] = useState({ width: 0, gutter: 16 });

  useEffect(() => {
    const element = area.current;
    if (!element) return;
    const measure = (): void => {
      const gutter = Number.parseFloat(getComputedStyle(element).getPropertyValue("--gutter"));
      setBox({ width: element.clientWidth, gutter: Number.isFinite(gutter) ? gutter : 16 });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [area]);

  const max = Math.max(CHAT_MIN_WIDTH, box.width - 2 * box.gutter);
  const clamp = (value: number): number => Math.min(max, Math.max(CHAT_MIN_WIDTH, value));
  const shown = clamp(width);
  // Nothing to widen into (narrow window): no handle.
  if (max <= CHAT_MIN_WIDTH) return null;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!dragging || !area.current) return;
    save(clamp(event.clientX - area.current.getBoundingClientRect().left - box.gutter));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next = KEYS[event.key];
    if (!next) return;
    event.preventDefault();
    save(clamp(next(shown, max)));
  };

  return (
    // A focusable separator with a value is the WAI-ARIA window splitter (an interactive widget); jsx-a11y treats
    // every separator as static.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Chat width"
      aria-valuemin={CHAT_MIN_WIDTH}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(shown)}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={dragging ? "chat-width-handle chat-width-dragging" : "chat-width-handle"}
      style={{ left: `${String(box.gutter + shown)}px` }}
      title="Drag to widen the chat (double-click to reset)"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => {
        setDragging(false);
      }}
      onDoubleClick={() => {
        save(CHAT_MIN_WIDTH);
      }}
      onKeyDown={onKeyDown}
    />
  );
};
