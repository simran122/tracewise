import { type KeyboardEvent, type ReactElement, useId, useState } from "react";
import { Button } from "../../shared/ui/Button.js";
import { CHAT_COMMANDS, type CommandActions, parseInput } from "./commands.js";

export interface ComposerProps {
  readonly onSend: (text: string) => void;
  readonly actions: CommandActions;
  readonly busy: boolean;
  readonly placeholder: string;
  readonly onUnknownCommand: (name: string) => void;
}

/** Enter sends, Shift+Enter adds a line. `/` commands act on the run. */
export const Composer = ({
  onSend,
  actions,
  busy,
  placeholder,
  onUnknownCommand,
}: ComposerProps): ReactElement => {
  const [text, setText] = useState("");
  const inputId = useId();

  const submit = (): void => {
    const parsed = parseInput(text);
    if (parsed.kind === "message" && !parsed.text) return;
    if (parsed.kind === "message") onSend(parsed.text);
    else if (parsed.kind === "command") parsed.command.run(actions, parsed.argument);
    else {
      onUnknownCommand(parsed.name);
      return;
    }
    setText("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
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
      <div className="compose-box">
        <label htmlFor={inputId} className="visually-hidden">
          Message the Lead
        </label>
        <textarea
          id={inputId}
          rows={1}
          value={text}
          placeholder={placeholder}
          onChange={(event) => {
            setText(event.target.value);
          }}
          onKeyDown={onKeyDown}
        />
        <Button
          type="submit"
          variant="primary"
          icon="arrow-up"
          className="send"
          aria-label="Send"
          busy={busy}
          disabled={!text.trim()}
        />
      </div>
      <div className="hints" aria-label="Commands">
        {CHAT_COMMANDS.map((command) => (
          <button
            key={command.name}
            type="button"
            title={command.help}
            onClick={() => {
              setText(`/${command.name} `);
              document.getElementById(inputId)?.focus();
            }}
          >
            {command.usage}
          </button>
        ))}
      </div>
    </form>
  );
};
