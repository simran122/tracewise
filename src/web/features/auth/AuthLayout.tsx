import { APP_NAME } from "../../../shared/constants.js";
import type { ReactElement, ReactNode } from "react";
import { leadAgent } from "../../shared/lib/agents.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";

/** Centered card for the sign-in and setup screens (before the app shell exists). */
export const AuthLayout = ({
  title,
  subtitle,
  children,
}: {
  readonly title: string;
  readonly subtitle?: ReactNode;
  readonly children: ReactNode;
}): ReactElement => (
  <main className="auth-page">
    <section className="auth-card" aria-labelledby="auth-title">
      <div className="auth-brand">
        <AgentIcon agent={leadAgent} size={26} />
        <span>{APP_NAME}</span>
      </div>
      <h1 id="auth-title">{title}</h1>
      {subtitle ? <p className="muted">{subtitle}</p> : null}
      {children}
    </section>
  </main>
);
