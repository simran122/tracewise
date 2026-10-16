import type { CSSProperties, ReactElement } from "react";
import { cx } from "../lib/cx.js";
import { ICONS, type IconName } from "./icons.js";

export interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  readonly className?: string;
  /** Accessible name; omit for decorative icons. */
  readonly label?: string;
}

const maskStyle = (url: string, size: number): CSSProperties => ({
  width: size,
  height: size,
  maskImage: `url("${url}")`,
  WebkitMaskImage: `url("${url}")`,
});

/** Line icon file drawn with CSS mask, so it takes `currentColor`. */
export const Icon = ({ name, size = 18, className, label }: IconProps): ReactElement => (
  <span
    className={cx("icon", className)}
    style={maskStyle(ICONS[name], size)}
    {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
  />
);
