import { type ReactElement, type ReactNode, useId } from "react";
import { InlineNote, type Note } from "../../shared/ui/InlineNote.js";

/** Label + help on the left, compact control on the right (your settings layout). */
export const Setting = ({
  title,
  help,
  note,
  children,
}: {
  readonly title: string;
  readonly help: ReactNode;
  readonly note?: Note | null | undefined;
  readonly children: (labelId: string) => ReactNode;
}): ReactElement => {
  const labelId = useId();
  return (
    <div className="setting">
      <div className="setting-what">
        <b id={labelId}>{title}</b>
        <span>{help}</span>
        {/* Errors read as sentences: they go under the description, not beside the control. */}
        {note?.tone === "err" ? <InlineNote note={note} /> : null}
      </div>
      <div className="setting-control">
        {note?.tone === "err" ? null : <InlineNote note={note} />}
        {children(labelId)}
      </div>
    </div>
  );
};
