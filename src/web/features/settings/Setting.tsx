import { type ReactElement, type ReactNode, useId } from "react";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { Icon } from "../../shared/ui/Icon.js";

export type SaveStatus =
  | { readonly key: keyof AppSettings; readonly ok: true }
  | { readonly key: keyof AppSettings; readonly ok: false; readonly error: string };

export const SAVED_VISIBLE_MS = 2200;

/** Inline result next to the control you changed: "✓ Saved" fades out; an error stays until the next change. */
const SaveNote = ({ status }: { readonly status: SaveStatus | undefined }): ReactElement => (
  <span className="save-note" role="status" aria-live="polite">
    {status?.ok ? (
      <span className="save-note-ok">
        <Icon name="check" size={14} /> Saved
      </span>
    ) : status ? (
      <span className="save-note-err">{status.error}</span>
    ) : null}
  </span>
);

/** Label + help on the left, compact control on the right (your settings layout). */
export const Setting = ({
  title,
  help,
  status,
  children,
}: {
  readonly title: string;
  readonly help: ReactNode;
  readonly status?: SaveStatus | undefined;
  readonly children: (labelId: string) => ReactNode;
}): ReactElement => {
  const labelId = useId();
  return (
    <div className="setting">
      <div className="setting-what">
        <b id={labelId}>{title}</b>
        <span>{help}</span>
      </div>
      <div className="setting-control">
        <SaveNote status={status} />
        {children(labelId)}
      </div>
    </div>
  );
};
