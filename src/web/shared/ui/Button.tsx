import type { ButtonHTMLAttributes, ReactElement, ReactNode, Ref } from "react";
import { cx } from "../lib/cx.js";
import { Icon } from "./Icon.js";
import type { IconName } from "./icons.js";

export type ButtonVariant = "default" | "primary" | "quiet" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: "sm" | "md";
  readonly icon?: IconName;
  readonly busy?: boolean;
  readonly ref?: Ref<HTMLButtonElement>;
  readonly children?: ReactNode;
}

export const Button = ({
  variant = "default",
  size = "md",
  icon,
  busy = false,
  className,
  children,
  type = "button",
  disabled,
  ...rest
}: ButtonProps): ReactElement => (
  <button
    {...rest}
    type={type}
    disabled={disabled ?? busy}
    aria-busy={busy || undefined}
    className={cx(
      "btn",
      `btn-${variant}`,
      size === "sm" && "btn-sm",
      !children && "btn-icon-only",
      className,
    )}
  >
    {busy ? (
      <Icon name="loader-circle" size={16} className="spin" />
    ) : icon ? (
      <Icon name={icon} size={16} />
    ) : null}
    {children}
  </button>
);
