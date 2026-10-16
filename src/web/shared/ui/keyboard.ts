export type Orientation = "horizontal" | "vertical" | "both";

type Move = (index: number, count: number) => number;

const next: Move = (i, n) => (i + 1) % n;
const previous: Move = (i, n) => (i - 1 + n) % n;
const first: Move = () => 0;
const last: Move = (_i, n) => n - 1;

/** Arrow keys per WAI-ARIA orientation: horizontal tabs ignore ↑ ↓, listboxes ignore ← →, radio groups take all four. */
const MOVES: Readonly<Record<Orientation, Readonly<Record<string, Move>>>> = {
  horizontal: { ArrowRight: next, ArrowLeft: previous, Home: first, End: last },
  vertical: { ArrowDown: next, ArrowUp: previous, Home: first, End: last },
  both: { ArrowRight: next, ArrowDown: next, ArrowLeft: previous, ArrowUp: previous, Home: first, End: last },
};

/** Roving index for arrow-key navigation inside a composite widget. */
export const nextIndex = (
  key: string,
  index: number,
  count: number,
  orientation: Orientation,
): number | null => {
  const move = MOVES[orientation][key];
  return move && count > 0 ? move(index, count) : null;
};
