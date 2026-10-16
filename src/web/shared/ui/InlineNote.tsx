import { type ReactElement, useEffect, useState } from "react";
import { cx } from "../lib/cx.js";
import { Icon } from "./Icon.js";

/** A result shown right where it happened (no pop-up toasts). */
export interface Note {
  readonly tone: "ok" | "err" | "neutral";
  readonly text: string;
  /** Which control it belongs to, when one note is shared by several (e.g. a settings row). */
  readonly key?: string;
}

export const NOTE_VISIBLE_MS = 2200;

/** A note that clears itself when it's a success; errors stay until the next action replaces them. */
export const useNote = (): readonly [Note | null, (note: Note | null) => void] => {
  const [note, setNote] = useState<Note | null>(null);
  useEffect(() => {
    if (note?.tone !== "ok") return;
    const timer = setTimeout(() => {
      setNote(null);
    }, NOTE_VISIBLE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [note]);
  return [note, setNote];
};

/** Polite live region next to the control: "✓ Saved" fades out, an error stays. */
export const InlineNote = ({ note }: { readonly note: Note | null | undefined }): ReactElement => (
  <span className="save-note" role="status" aria-live="polite">
    {note ? (
      <span className={cx(note.tone === "ok" && "save-note-ok", note.tone === "err" && "save-note-err")}>
        {note.tone === "ok" ? <Icon name="check" size={14} /> : null}
        {note.text}
      </span>
    ) : null}
  </span>
);
