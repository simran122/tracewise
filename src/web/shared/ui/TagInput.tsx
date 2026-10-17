import { type KeyboardEvent, type ReactElement, useId, useState } from "react";
import { Icon } from "./Icon.js";

export interface TagInputProps {
  readonly label: string;
  readonly values: readonly string[];
  readonly onChange: (values: string[]) => void;
  readonly placeholder?: string;
  readonly hint?: string;
}

/**
 * A list of short values (built from scratch, no native control). Enter or comma adds; Backspace on an empty field
 * removes the last tag; each tag has its own remove button. Duplicates are ignored.
 */
export const TagInput = ({ label, values, onChange, placeholder, hint }: TagInputProps): ReactElement => {
  const id = useId();
  const hintId = `${id}-hint`;
  const [draft, setDraft] = useState("");

  const add = (): void => {
    const value = draft.trim().replace(/,$/, "").trim();
    if (value && !values.includes(value)) onChange([...values, value]);
    setDraft("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      add();
    } else if (event.key === "Backspace" && draft === "" && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  return (
    <div className="field tag-field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <div className="tags">
        <ul className="tag-list" aria-label={`${label}: ${values.length} added`}>
          {values.map((value) => (
            <li key={value} className="tag">
              <span className="mono">{value}</span>
              <button
                type="button"
                aria-label={`Remove ${value}`}
                onClick={() => {
                  onChange(values.filter((v) => v !== value));
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </li>
          ))}
        </ul>
        <input
          id={id}
          className="mono"
          value={draft}
          placeholder={values.length === 0 ? placeholder : undefined}
          aria-describedby={hint ? hintId : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={onKeyDown}
          onBlur={add}
        />
      </div>
      {hint ? (
        <span id={hintId} className="field-hint">
          {hint}
        </span>
      ) : null}
    </div>
  );
};
