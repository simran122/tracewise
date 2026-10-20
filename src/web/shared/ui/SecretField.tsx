import { type ReactElement, useId, useState } from "react";
import { TimeAgo } from "./TimeAgo.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";

export interface SecretFieldProps {
  readonly label: string;
  readonly placeholder: string;
  readonly saved: boolean;
  readonly updatedAt: string | null;
  readonly multiline?: boolean;
  readonly onSave: (value: string) => Promise<unknown>;
  readonly onClear: () => Promise<unknown>;
}

/**
 * Write-only credential (PLAN §9.5): once saved it shows "Saved ✓ · updated …", never the value.
 * Replace types a new value; Clear removes it. The typed value is dropped from memory after saving.
 */
export const SecretField = ({
  label,
  placeholder,
  saved,
  updatedAt,
  multiline = false,
  onSave,
  onClear,
}: SecretFieldProps): ReactElement => {
  const id = useId();
  const [editing, setEditing] = useState(!saved);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = (action: () => Promise<unknown>, after: () => void): void => {
    setBusy(true);
    setError(null);
    action()
      .then(after)
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : "Couldn't save.");
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const save = (): void => {
    if (!value) return;
    run(
      () => onSave(value),
      () => {
        setValue("");
        setEditing(false);
      },
    );
  };

  return (
    <div className="secret-field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {editing ? (
        <div className="secret-edit">
          {multiline ? (
            <textarea
              id={id}
              className="input textarea mono"
              rows={4}
              placeholder={placeholder}
              value={value}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setValue(event.target.value);
              }}
            />
          ) : (
            <input
              id={id}
              className="input mono"
              placeholder={placeholder}
              value={value}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setValue(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  save();
                }
              }}
            />
          )}
          <div className="row">
            <Button size="sm" variant="primary" busy={busy} disabled={!value} onClick={save}>
              Save
            </Button>
            {saved ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setValue("");
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="secret-saved" id={id}>
          <span className="secret-saved-text">
            <Icon name="check" size={14} /> Saved
            {updatedAt ? (
              <>
                {" · updated "}
                <TimeAgo iso={updatedAt} />
              </>
            ) : null}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setEditing(true);
            }}
          >
            Replace
          </Button>
          <Button
            size="sm"
            variant="ghost"
            busy={busy}
            onClick={() => {
              run(onClear, () => {
                setEditing(true);
              });
            }}
          >
            Clear
          </Button>
        </div>
      )}
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
};
