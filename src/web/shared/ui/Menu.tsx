import { type KeyboardEvent, type ReactElement, useEffect, useId, useRef, useState } from "react";
import { Icon } from "./Icon.js";
import type { IconName } from "./icons.js";
import { nextIndex } from "./keyboard.js";
import { usePopup } from "./Select.js";

export interface MenuAction {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
  readonly onSelect: () => void;
}

/**
 * Menu button (WAI-ARIA APG): an icon button that opens a short list of actions in the shared dropdown popup. Open,
 * focus moves to the menu (its active item announced through aria-activedescendant): ↑ ↓ Home End move, Enter/Space
 * run the action, Esc closes and returns focus to the button.
 */
export const Menu = ({
  label,
  actions,
  icon = "ellipsis",
}: {
  /** Accessible name of the button and its menu, e.g. "shop-api agent". */
  readonly label: string;
  readonly actions: readonly MenuAction[];
  readonly icon?: IconName;
}): ReactElement => {
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const { refs, floatingStyles } = usePopup(open, setOpen);

  useEffect(() => {
    if (open) menu.current?.focus();
  }, [open]);

  const close = (): void => {
    setOpen(false);
    button.current?.focus();
  };

  const run = (index: number): void => {
    close();
    actions[index]?.onSelect();
  };

  const openAt = (index: number): void => {
    setActive(index);
    setOpen(true);
  };

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      openAt(event.key === "ArrowUp" ? actions.length - 1 : 0);
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      run(active);
      return;
    }
    const next = nextIndex(event.key, active, actions.length, "vertical");
    if (next !== null) {
      event.preventDefault();
      setActive(next);
    }
  };

  return (
    <>
      <button
        ref={(node) => {
          refs.setReference(node);
          button.current = node;
        }}
        type="button"
        className="btn btn-ghost btn-sm btn-icon-only menu-button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${baseId}-menu` : undefined}
        onClick={() => {
          if (open) close();
          else openAt(0);
        }}
        onKeyDown={onButtonKeyDown}
      >
        <Icon name={icon} size={16} />
      </button>
      {open ? (
        <div
          ref={(node) => {
            refs.setFloating(node);
            menu.current = node;
          }}
          id={`${baseId}-menu`}
          role="menu"
          tabIndex={-1}
          aria-label={label}
          aria-activedescendant={`${baseId}-item-${String(active)}`}
          className="select-list menu-list"
          style={floatingStyles}
          onKeyDown={onMenuKeyDown}
        >
          {actions.map((action, index) => (
            // Items are never focused (focus stays on the menu, aria-activedescendant points here).
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
            <div
              key={action.id}
              id={`${baseId}-item-${String(index)}`}
              role="menuitem"
              data-active={index === active || undefined}
              className="select-option menu-item"
              onPointerMove={() => {
                setActive(index);
              }}
              onPointerDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                run(index);
              }}
            >
              {action.icon ? <Icon name={action.icon} size={15} /> : null}
              <span className="grow">{action.label}</span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
};
