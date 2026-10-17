import { type KeyboardEvent, type ReactElement, useId, useState } from "react";
import { cx } from "../lib/cx.js";
import { Icon } from "./Icon.js";
import { nextIndex } from "./keyboard.js";
import { type SelectOption, usePopup } from "./Select.js";

export interface MultiSelectProps<T extends string> {
  readonly options: readonly SelectOption<T>[];
  readonly values: readonly T[];
  readonly onChange: (values: T[]) => void;
  /** What the closed trigger shows for the current choice, e.g. "All agents" or "3 agents". */
  readonly summary: string;
  readonly id?: string;
  /** Accessible name when no visible <label> points at `id`. */
  readonly label?: string;
}

/**
 * Multi-select combobox (WAI-ARIA APG listbox with aria-multiselectable): focus stays on the trigger.
 * ↑ ↓ Home End move, Enter/Space toggle the active option and keep the list open, Esc or Tab close.
 * For short lists (no virtualisation); the popup is shared with Select.
 */
export const MultiSelect = <T extends string>({
  options,
  values,
  onChange,
  summary,
  id,
  label,
}: MultiSelectProps<T>): ReactElement => {
  const baseId = useId();
  const triggerId = id ?? `${baseId}-trigger`;
  const listId = `${baseId}-list`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const { refs, floatingStyles } = usePopup(open, setOpen);

  const toggle = (index: number): void => {
    const option = options[index];
    if (!option) return;
    onChange(
      values.includes(option.value) ? values.filter((v) => v !== option.value) : [...values, option.value],
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        setActive(0);
        setOpen(true);
      }
      return;
    }
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle(active);
      return;
    }
    const next = nextIndex(event.key, active, options.length, "vertical");
    if (next !== null) {
      event.preventDefault();
      setActive(next);
    }
  };

  return (
    <div className="select">
      <button
        ref={(node) => {
          refs.setReference(node);
        }}
        id={triggerId}
        type="button"
        role="combobox"
        className="select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open ? `${baseId}-opt-${String(active)}` : undefined}
        {...(label ? { "aria-label": label } : {})}
        onClick={() => {
          setActive(0);
          setOpen(!open);
        }}
        onKeyDown={onKeyDown}
      >
        <span className="select-value">
          <span className="ellipsis">{summary}</span>
        </span>
        <Icon name="chevron-down" size={16} className="select-chevron" />
      </button>
      {open ? (
        <div
          ref={(node) => {
            refs.setFloating(node);
          }}
          id={listId}
          role="listbox"
          aria-multiselectable="true"
          aria-labelledby={triggerId}
          className="select-list"
          style={floatingStyles}
        >
          {options.map((option, index) => (
            // Options are never focused (focus stays on the combobox, aria-activedescendant points here);
            // the keyboard is handled on the trigger, per the APG pattern.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
            <div
              key={option.value}
              id={`${baseId}-opt-${String(index)}`}
              role="option"
              aria-selected={values.includes(option.value)}
              data-active={index === active || undefined}
              className={cx("select-option", "multi-option")}
              onPointerMove={() => {
                setActive(index);
              }}
              onPointerDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                toggle(index);
              }}
            >
              {option.icon}
              <span className="ellipsis grow">{option.label}</span>
              <Icon name="check" size={15} className="select-tick" />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};
