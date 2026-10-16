import { type KeyboardEvent, type ReactElement, type ReactNode, useRef } from "react";
import { nextIndex } from "./keyboard.js";

export interface SegmentOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
}

export interface SegmentedControlProps<T extends string> {
  readonly options: readonly SegmentOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  /** Accessible name, or the id of a visible label. */
  readonly label: string | { readonly labelledBy: string };
  readonly size?: "sm" | "md";
}

/** 2–4 exclusive choices: WAI-ARIA radio group (arrows move and select, one tab stop). */
export const SegmentedControl = <T extends string>({
  options,
  value,
  onChange,
  label,
  size = "md",
}: SegmentedControlProps<T>): ReactElement => {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent, index: number): void => {
    const next = nextIndex(event.key, index, options.length, "both");
    const option = next === null ? undefined : options[next];
    if (next === null || !option) return;
    event.preventDefault();
    onChange(option.value);
    refs.current[next]?.focus();
  };
  return (
    <div
      className={size === "sm" ? "seg seg-sm" : "seg"}
      role="radiogroup"
      {...(typeof label === "string" ? { "aria-label": label } : { "aria-labelledby": label.labelledBy })}
    >
      {options.map((option, index) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              refs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              onChange(option.value);
            }}
            onKeyDown={(event) => {
              onKeyDown(event, index);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
};
