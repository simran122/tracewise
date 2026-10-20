import { type ReactElement, type ReactNode, useEffect, useId, useRef } from "react";
import { cx } from "../lib/cx.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: ReactNode;
  /** Omit for a confirmation whose title and description say it all: no empty body above the footer. */
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  /** sm: one or two fields · md: a form · lg: long content (each a fixed height). */
  readonly width?: "sm" | "md" | "lg";
  /** Height follows the content (capped to the viewport) instead of the size's fixed height: for a short form or a confirmation. */
  readonly fitContent?: boolean;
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
  fitContent = false,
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
      className={cx("dialog", `dialog-${width}`, fitContent && "dialog-fit")}
      aria-labelledby={titleId}
      {...(description ? { "aria-describedby": descriptionId } : {})}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        // Esc in an open dropdown closes the dropdown (its own key handler), not the dialog around it.
        if (ref.current?.querySelector('[role="listbox"]')) return;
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
          {children ? <div className="dialog-content">{children}</div> : null}
          {footer ? <footer className="dialog-foot">{footer}</footer> : null}
        </div>
      ) : null}
    </dialog>
  );
};

/** While a dialog's content loads: one shimmer over the whole body (dialogs have a fixed height). */
export const DialogLoading = (): ReactElement => (
  <div className="skeleton dialog-state-fill" role="status" aria-label="Loading" />
);

/** The content couldn't load: the reason, centred in the body under an error icon. */
export const DialogError = ({ message }: { readonly message: string }): ReactElement => (
  <div className="dialog-state" role="alert">
    <Icon name="triangle-alert" size={30} />
    <p>{message}</p>
  </div>
);
