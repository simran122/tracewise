import type { ReactElement, ReactNode } from "react";
import { errorText } from "../api/http.js";
import { Icon } from "./Icon.js";
import { InlineNote, type Note, useNote } from "./InlineNote.js";

/** Copies `text` on demand; the note says "Copied" (it clears itself) or why it couldn't. */
export const useCopy = (text: string): readonly [Note | null, () => void] => {
  const [note, setNote] = useNote();
  const copy = (): void => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setNote({ tone: "ok", text: "Copied" });
      })
      .catch((error: unknown) => {
        setNote({ tone: "err", text: `Couldn't copy: ${errorText(error)}` });
      });
  };
  return [note, copy];
};

export interface CopyChipProps {
  /** Exactly what is copied and shown (a file:line, a reference, a repo id). */
  readonly text: string;
  /** A logo or icon before the text. */
  readonly mark?: ReactNode;
}

/** A monospace chip that copies its text; "Copied" shows in place of the copy icon (no toast). */
export const CopyChip = ({ text, mark }: CopyChipProps): ReactElement => {
  const [note, copy] = useCopy(text);
  return (
    <button type="button" className="copy-chip" title={`Copy ${text}`} onClick={copy}>
      {mark}
      <span className="copy-chip-text">{text}</span>
      {note ? <InlineNote note={note} /> : <Icon name="copy" size={13} />}
    </button>
  );
};
