import type { ReactElement, ReactNode } from "react";
import { cx } from "../lib/cx.js";

export interface PanelProps {
  readonly title?: ReactNode;
  readonly actions?: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
  readonly as?: "section" | "div" | "article";
}

export const Panel = ({
  title,
  actions,
  className,
  children,
  as: Tag = "section",
}: PanelProps): ReactElement => (
  <Tag className={cx("panel", className)}>
    {title || actions ? (
      <header className="panel-head">
        {title ? <h2 className="panel-title">{title}</h2> : null}
        {actions ? <div className="panel-actions">{actions}</div> : null}
      </header>
    ) : null}
    {children}
  </Tag>
);

export const PageHeader = ({
  title,
  subtitle,
  actions,
}: {
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly actions?: ReactNode;
}): ReactElement => (
  <header className="page-head">
    <div className="grow">
      <h1>{title}</h1>
      {subtitle ? <p className="page-subtitle">{subtitle}</p> : null}
    </div>
    {actions ? <div className="row">{actions}</div> : null}
  </header>
);

export interface EmptyStateProps {
  readonly title: string;
  readonly children?: ReactNode;
  readonly action?: ReactNode;
  readonly art?: ReactNode;
  /** Take the remaining space and sit in its centre (a page or pane with nothing else to show). */
  readonly fill?: boolean;
}

export const EmptyState = ({ title, children, action, art, fill = false }: EmptyStateProps): ReactElement => (
  <div className={fill ? "empty empty-fill" : "empty"}>
    {art ? <div className="empty-art">{art}</div> : null}
    <h2 className="empty-title">{title}</h2>
    {children ? <p>{children}</p> : null}
    {action}
  </div>
);
