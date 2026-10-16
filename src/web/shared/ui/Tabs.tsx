import { type KeyboardEvent, type ReactElement, type ReactNode, useId, useRef } from "react";
import { nextIndex } from "./keyboard.js";

export interface TabItem<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly badge?: ReactNode;
}

export interface TabsProps<T extends string> {
  readonly items: readonly TabItem<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly label: string;
  /** Renders the active panel. */
  readonly children: ReactNode;
}

/** WAI-ARIA tabs with automatic activation: ← → Home End move and select. */
export const Tabs = <T extends string>({
  items,
  value,
  onChange,
  label,
  children,
}: TabsProps<T>): ReactElement => {
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent, index: number): void => {
    const next = nextIndex(event.key, index, items.length, "horizontal");
    const item = next === null ? undefined : items[next];
    if (next === null || !item) return;
    event.preventDefault();
    onChange(item.value);
    refs.current[next]?.focus();
  };
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label}>
        {items.map((item, index) => {
          const selected = item.value === value;
          return (
            <button
              key={item.value}
              ref={(node) => {
                refs.current[index] = node;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${item.value}`}
              aria-selected={selected}
              aria-controls={`${id}-panel`}
              tabIndex={selected ? 0 : -1}
              onClick={() => {
                onChange(item.value);
              }}
              onKeyDown={(event) => {
                onKeyDown(event, index);
              }}
            >
              {item.label}
              {item.badge}
            </button>
          );
        })}
      </div>
      <div className="tab-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${value}`}>
        {children}
      </div>
    </>
  );
};
