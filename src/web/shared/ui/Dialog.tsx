import { type ReactElement, type ReactNode, useEffect, useId, useRef } from "react";
import { Button } from "./Button.js";

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly width?: "md" | "lg";
}

/**
 * Modal dialog on the platform's <dialog> (top layer, focus containment, Esc, inert background).
 * It is a container, not a form control, so it stays within the "no native controls" rule.
 * Mark the field that should receive focus on open with `data-autofocus`.
 */
export const Dialog = ({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  width = "md",
}: DialogProps): ReactElement => {
  const ref = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      // showModal focuses the first focusable element (the close button); a field marked data-autofocus wins.
      dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={`dialog dialog-${width}`}
      aria-labelledby={titleId}
      {...(description ? { "aria-describedby": descriptionId } : {})}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {open ? (
        <div className="dialog-body">
          <header className="dialog-head">
            <div className="grow">
              <h2 id={titleId}>{title}</h2>
              {description ? (
                <p id={descriptionId} className="muted">
                  {description}
                </p>
              ) : null}
            </div>
            <Button variant="ghost" icon="x" aria-label="Close" onClick={onClose} />
          </header>
          <div className="dialog-content">{children}</div>
          {footer ? <footer className="dialog-foot">{footer}</footer> : null}
        </div>
      ) : null}
    </dialog>
  );
};
