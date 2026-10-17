import { autoUpdate, flip, offset, shift, size, useFloating } from "@floating-ui/react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { cx } from "../lib/cx.js";
import { Icon } from "./Icon.js";
import { nextIndex } from "./keyboard.js";

export interface SelectOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly hint?: string;
}

export interface SelectProps<T extends string> {
  readonly options: readonly SelectOption<T>[];
  readonly value: T | null;
  readonly onChange: (value: T) => void;
  /** Accessible name when no visible <label> points at `id`. */
  readonly label?: string;
  readonly id?: string;
  readonly placeholder?: string;
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  readonly onBlur?: () => void;
}

const OPTION_HEIGHT = 34;
const TYPEAHEAD_RESET_MS = 600;

/**
 * The list popup every dropdown shares: placed under its trigger (flipping and shifting to stay on screen, at least
 * as wide as the trigger, at most 300px tall) and closed by a pointer down anywhere outside it.
 */
export const usePopup = (open: boolean, setOpen: (open: boolean) => void): ReturnType<typeof useFloating> => {
  const popup = useFloating({
    open,
    placement: "bottom-start",
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply({ rects, availableHeight, elements }) {
          elements.floating.style.minWidth = `${rects.reference.width}px`;
          elements.floating.style.maxHeight = `${Math.min(300, availableHeight)}px`;
        },
      }),
    ],
  });
  const { refs } = popup;
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (refs.reference.current instanceof Node && refs.reference.current.contains(target)) return;
      if (refs.floating.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
    };
  }, [open, refs, setOpen]);
  return popup;
};

/**
 * Select-only combobox (WAI-ARIA APG): focus stays on the trigger, the active option is announced through
 * aria-activedescendant. ↑ ↓ Home End move, Enter/Space choose, Esc closes, typing jumps (type-ahead).
 * Positioned with Floating UI; long lists are virtualised.
 */
export const Select = <T extends string>({
  options,
  value,
  onChange,
  label,
  id,
  placeholder = "Choose…",
  invalid = false,
  disabled = false,
  onBlur,
}: SelectProps<T>): ReactElement => {
  "use no memo"; // TanStack Virtual returns fresh functions each render; the compiler must not memoize around them.
  const baseId = useId();
  const triggerId = id ?? `${baseId}-trigger`;
  const listId = `${baseId}-list`;
  const [open, setOpen] = useState(false);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const [active, setActive] = useState(Math.max(selectedIndex, 0));
  const typed = useRef({ text: "", at: 0 });
  const listRef = useRef<HTMLDivElement | null>(null);

  const { refs, floatingStyles } = usePopup(open, setOpen);

  // Known and intended: the compiler skips this component (see "use no memo" above).
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: open ? options.length : 0,
    getScrollElement: () => listRef.current,
    estimateSize: () => OPTION_HEIGHT,
    overscan: 8,
  });

  useEffect(() => {
    if (open) virtualizer.scrollToIndex(active, { align: "auto" });
  }, [open, active, virtualizer]);

  const openAt = (index: number): void => {
    setActive(index);
    setOpen(true);
  };

  const choose = (index: number): void => {
    const option = options[index];
    if (option) onChange(option.value);
    setOpen(false);
  };

  const typeAhead = (key: string): void => {
    const now = Date.now();
    const text = (now - typed.current.at > TYPEAHEAD_RESET_MS ? "" : typed.current.text) + key.toLowerCase();
    typed.current = { text, at: now };
    const start = open ? active : Math.max(selectedIndex, 0);
    const ordered = [...options.slice(start + (text.length === 1 ? 1 : 0)), ...options.slice(0, start + 1)];
    const match = ordered.find((option) => option.label.toLowerCase().startsWith(text));
    if (!match) return;
    const index = options.indexOf(match);
    if (open) setActive(index);
    else onChange(match.value);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey) {
      typeAhead(event.key);
      return;
    }
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        openAt(Math.max(selectedIndex, 0));
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === "Enter" || event.key === " " || event.key === "Tab") {
      if (event.key !== "Tab") event.preventDefault();
      choose(active);
      return;
    }
    const next = nextIndex(event.key, active, options.length, "vertical");
    if (next !== null) {
      event.preventDefault();
      setActive(next);
    }
  };

  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const activeId = open ? `${baseId}-opt-${active}` : undefined;

  return (
    <div className="select">
      <button
        ref={refs.setReference}
        id={triggerId}
        type="button"
        role="combobox"
        className="select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={activeId}
        aria-invalid={invalid || undefined}
        {...(label ? { "aria-label": label } : {})}
        disabled={disabled}
        onClick={() => {
          if (open) setOpen(false);
          else openAt(Math.max(selectedIndex, 0));
        }}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
      >
        <span className={cx("select-value", !selected && "muted")}>
          {selected?.icon}
          {/* Every label sits in the same grid cell, hidden but measured, so the select is as wide as its longest
              option wherever it isn't stretched, and doesn't change width as the choice changes. */}
          <span className="select-text">
            <span className="ellipsis">{selected?.label ?? placeholder}</span>
            {options.map((option) => (
              <span key={option.value} className="select-sizer" aria-hidden="true">
                {option.label}
              </span>
            ))}
          </span>
        </span>
        <Icon name="chevron-down" size={16} className="select-chevron" />
      </button>
      {open ? (
        <div
          ref={(node) => {
            refs.setFloating(node);
            listRef.current = node;
          }}
          id={listId}
          role="listbox"
          aria-labelledby={triggerId}
          className="select-list"
          style={floatingStyles}
        >
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const option = options[item.index];
              if (!option) return null;
              return (
                // Options are never focused (focus stays on the combobox, aria-activedescendant points here);
                // the keyboard is handled on the trigger, per the APG select-only combobox pattern.
                // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
                <div
                  key={option.value}
                  id={`${baseId}-opt-${item.index}`}
                  role="option"
                  aria-selected={option.value === value}
                  aria-setsize={options.length}
                  aria-posinset={item.index + 1}
                  data-active={item.index === active || undefined}
                  className="select-option"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    height: item.size,
                    transform: `translateY(${item.start}px)`,
                  }}
                  onPointerMove={() => {
                    setActive(item.index);
                  }}
                  onPointerDown={(event) => {
                    event.preventDefault();
                  }}
                  onClick={() => {
                    choose(item.index);
                  }}
                >
                  {option.icon}
                  <span className="ellipsis grow">{option.label}</span>
                  {option.hint ? <span className="select-hint">{option.hint}</span> : null}
                  <Icon name="check" size={15} className="select-tick" />
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
};
