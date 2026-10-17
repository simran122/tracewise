import type { ReactElement } from "react";
import type { ClaudeStatus } from "../../../shared/schemas/claude.js";
import { errorText } from "../../shared/api/http.js";
import { useCheckClaude, useClaudeStatus } from "../../shared/api/queries.js";
import { CLAUDE_STATE_VIEW } from "../../shared/lib/claude.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { Setting } from "./Setting.js";

const RE_LOGIN = "Run claude in a terminal, then /login.";

/** One line under the title: the account when signed in, otherwise what to do (PLAN §10b re-login is yours). */
const HELP: Readonly<Record<ClaudeStatus["state"], (status: ClaudeStatus) => string>> = {
  connected: (status) => [status.email, status.plan && `${status.plan} plan`].filter(Boolean).join(" · "),
  signedOut: () => RE_LOGIN,
  notSubscription: () => `Not your claude.ai login. ${RE_LOGIN}`,
  unavailable: (status) => status.message,
};

/** Claude Code's sign-in: every run uses your subscription through it, never an API key. */
export const ClaudePanel = (): ReactElement => {
  const { data: status } = useClaudeStatus();
  const check = useCheckClaude();
  const view = status ? CLAUDE_STATE_VIEW[status.state] : null;
  return (
    <Panel title="Claude" className="settings-group">
      <Setting
        title="Claude Code"
        help={status ? HELP[status.state](status) : "Checking…"}
        note={check.error ? { tone: "err", text: errorText(check.error) } : null}
      >
        {() => (
          <>
            {view ? (
              <Pill tone={view.tone}>
                <Icon name={view.icon} size={14} />
                {view.label}
              </Pill>
            ) : null}
            <Button
              size="sm"
              icon="refresh-cw"
              busy={check.isPending}
              onClick={() => {
                check.mutate();
              }}
            >
              Check again
            </Button>
          </>
        )}
      </Setting>
    </Panel>
  );
};
