import {
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
  useId,
} from "react";
import { cx } from "../lib/cx.js";

interface FieldFrameProps {
  readonly label: string;
  readonly hint?: ReactNode;
  readonly error?: string | undefined;
  readonly wide?: boolean;
  /** Spans two rows of the form grid (a tall control beside two short ones). */
  readonly tall?: boolean;
  /** The control is a group (radio group): label it with aria-labelledby instead of <label for>. */
  readonly group?: boolean;
  /** Renders the control with the ids it must use. */
  readonly children: (ids: FieldIds) => ReactNode;
}

export interface FieldIds {
  readonly id: string;
  readonly labelId: string;
  readonly describedBy: string | undefined;
}

/** Label + control + hint/error, wired with aria-describedby. Used for every form field (two per row). */
export const FieldFrame = ({
  label,
  hint,
  error,
  wide = false,
  tall = false,
  group = false,
  children,
}: FieldFrameProps): ReactElement => {
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cx("field", wide && "field-wide", tall && "field-tall")}>
      {group ? (
        <span className="field-label" id={labelId}>
          {label}
        </span>
      ) : (
        <label className="field-label" id={labelId} htmlFor={id}>
          {label}
        </label>
      )}
      {children({ id, labelId, describedBy })}
      {error ? (
        <span className="field-error" id={errorId} role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      ) : null}
    </div>
  );
};

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "id"> {
  readonly label: string;
  readonly hint?: ReactNode;
  readonly error?: string | undefined;
  readonly wide?: boolean;
  readonly ref?: Ref<HTMLInputElement>;
}

export const TextField = ({
  label,
  hint,
  error,
  wide,
  className,
  ...input
}: TextFieldProps): ReactElement => (
  <FieldFrame label={label} hint={hint} error={error} wide={wide ?? false}>
    {({ id, describedBy }) => (
      <input
        {...input}
        id={id}
        className={cx("input", className)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
    )}
  </FieldFrame>
);

export interface TextAreaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id"> {
  readonly label: string;
  readonly hint?: ReactNode;
  readonly error?: string | undefined;
  readonly wide?: boolean;
  readonly tall?: boolean;
  readonly ref?: Ref<HTMLTextAreaElement>;
}

export const TextArea = ({
  label,
  hint,
  error,
  wide,
  tall,
  className,
  ...area
}: TextAreaProps): ReactElement => (
  <FieldFrame label={label} hint={hint} error={error} wide={wide ?? false} tall={tall ?? false}>
    {({ id, describedBy }) => (
      <textarea
        {...area}
        id={id}
        className={cx("input textarea", className)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
    )}
  </FieldFrame>
);
