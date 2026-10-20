import { type KeyboardEvent, type ReactElement, useId, useRef, useState } from "react";
import { cx } from "../../shared/lib/cx.js";
import { Button } from "../../shared/ui/Button.js";
import { type ChatCommand, type CommandActions, parseInput, slashOptions } from "./commands.js";

export interface ComposerProps {
  /** Rejects when the message wasn't taken: it comes back into the box. */
  readonly onSend: (text: string) => Promise<void>;
  /** While the Lead is answering you: stops the answer (offered when the box is empty, so you can still queue more). */
  readonly onStop?: (() => void) | undefined;
  readonly actions: CommandActions;
  readonly busy: boolean;
  readonly placeholder: string;
  readonly onUnknownCommand: (name: string) => void;
}

/** Menu keys while the `/` menu is open (lookup map). */
type MenuKey = "ArrowDown" | "ArrowUp" | "Enter" | "Tab" | "Escape";
const MENU_KEYS: ReadonlySet<string> = new Set<MenuKey>(["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]);

/**
 * Enter sends, Shift+Enter adds a line. Typing `/` opens the command menu (like Claude Code): ↑/↓ choose, Enter or Tab
 * picks, Esc closes. The textarea keeps focus (WAI-ARIA listbox via aria-activedescendant).
 */
export const Composer = ({
  onSend,
  onStop,
  actions,
  busy,
  placeholder,
  onUnknownCommand,
}: ComposerProps): ReactElement => {
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  /** The text the menu was dismissed at (Esc or a click outside); typing or focusing again reopens it. */
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const listId = useId();
  const options = slashOptions(text);
  const open = options.length > 0 && dismissedAt !== text;
  const index = Math.min(active, options.length - 1);
  const optionId = (i: number): string => `${listId}-${String(i)}`;

  const update = (next: string): void => {
    setText(next);
    setActive(0);
  };

  const pick = (command: ChatCommand): void => {
    if (command.argument !== null) update(`/${command.name} `);
    else {
      command.run(actions, "");
      update("");
    }
    input.current?.focus();
  };

  const submit = (): void => {
    const parsed = parseInput(text);
    if (parsed.kind === "message" && !parsed.text) return;
    if (parsed.kind === "message") {
      const message = parsed.text;
      void onSend(message).catch(() => {
        setText((current) => (current === "" ? message : current));
      });
    } else if (parsed.kind === "command") parsed.command.run(actions, parsed.argument);
    else {
      onUnknownCommand(parsed.name);
      return;
    }
    update("");
  };

  const MENU: Readonly<Record<MenuKey, () => void>> = {
    ArrowDown: () => {
      setActive((index + 1) % options.length);
    },
    ArrowUp: () => {
      setActive((index - 1 + options.length) % options.length);
    },
    Enter: () => {
      const command = options[index];
      // A command typed in full whose argument is optional (`/stop`) runs as typed.
      if (command?.optional && text.trim().toLowerCase() === `/${command.name}`) submit();
      else if (command) pick(command);
    },
    Tab: () => {
      const command = options[index];
      if (command) pick(command);
    },
    Escape: () => {
      setDismissedAt(text);
    },
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (open && MENU_KEYS.has(event.key) && !event.shiftKey) {
      event.preventDefault();
      MENU[event.key as MenuKey]();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {open ? (
        <div id={listId} className="slash-menu" role="listbox" aria-label="Commands">
          {options.map((command, i) => (
            // Focus stays in the textarea (aria-activedescendant); clicks are a mouse convenience.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
            <div
              key={command.name}
              id={optionId(i)}
              role="option"
              aria-selected={i === index}
              className={cx("slash-option", i === index && "slash-option-active")}
              onPointerMove={() => {
                setActive(i);
              }}
              onMouseDown={(event) => {
                // Keep focus in the textarea.
                event.preventDefault();
              }}
              onClick={() => {
                pick(command);
              }}
            >
              <span className="slash-name">
                /{command.name}
                {command.argument ? <span className="slash-arg"> {command.argument}</span> : null}
              </span>
              <span className="slash-help">{command.help}</span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="compose-box">
        <label htmlFor={inputId} className="visually-hidden">
          Message the Lead
        </label>
        <textarea
          ref={input}
          id={inputId}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? optionId(index) : undefined}
          onChange={(event) => {
            update(event.target.value);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => {
            setDismissedAt(text);
          }}
          onFocus={() => {
            setDismissedAt(null);
          }}
        />
        {onStop && !text.trim() ? (
          <Button
            type="button"
            variant="primary"
            icon="circle-pause"
            className="send"
            aria-label="Stop the answer"
            onClick={onStop}
          />
        ) : (
          <Button
            type="submit"
            variant="primary"
            icon="arrow-up"
            className="send"
            aria-label="Send"
            busy={busy}
            disabled={!text.trim()}
          />
        )}
      </div>
    </form>
  );
};
