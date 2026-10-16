import type { ReactElement } from "react";
import { Store, useStore } from "../lib/store.js";
import type { Tone } from "../lib/status.js";
import { cx } from "../lib/cx.js";

interface ToastItem {
  readonly id: number;
  readonly text: string;
  readonly tone: Tone;
}

const TOAST_MS = 4000;
const toasts = new Store<readonly ToastItem[]>([]);
let counter = 0;

export const toast = (text: string, tone: Tone = "neutral"): void => {
  counter += 1;
  const id = counter;
  // The same message again replaces the one showing instead of stacking a copy.
  toasts.set([...toasts.get().filter((item) => item.text !== text), { id, text, tone }]);
  setTimeout(() => {
    toasts.set(toasts.get().filter((item) => item.id !== id));
  }, TOAST_MS);
};

/** Polite live region: mutation results and failures are announced without stealing focus. */
export const Toaster = (): ReactElement => {
  const items = useStore(toasts);
  return (
    <div className="toaster" role="status" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} className={cx("toast", `tone-${item.tone}`)}>
          {item.text}
        </div>
      ))}
    </div>
  );
};
