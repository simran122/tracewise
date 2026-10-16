import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { type ReactElement, use } from "react";
import type { SessionState } from "../shared/api/session.js";
import { leadAgent } from "../shared/lib/agents.js";
import { AgentIcon } from "../shared/ui/AgentIcon.js";
import { queryClient } from "./query-client.js";
import { router } from "./router.js";

const SignedOut = (): ReactElement => (
  <div className="signed-out">
    <AgentIcon agent={leadAgent} size={36} />
    <h1>Open Debug Agent from its link</h1>
    <p className="muted">
      The server prints a private link when it starts. Open that link (it ends in <code>#token=…</code>) to
      sign in on this browser.
    </p>
    <pre className="code">npm run server</pre>
  </div>
);

export const App = ({ session }: { readonly session: Promise<SessionState> }): ReactElement =>
  use(session) === "ready" ? (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  ) : (
    <SignedOut />
  );
