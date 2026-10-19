import { type ReactElement, useState } from "react";
import type { JiraConnection } from "../../../shared/schemas/jira.js";
import { errorText } from "../../shared/api/http.js";
import { useConnectJira, useDisconnectJira, useJiraConnection } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { Setting } from "./Setting.js";

const NOT_CONNECTED_HELP = "Your Atlassian login for fast Jira";

const helpFor = (status: JiraConnection | undefined): string => {
  if (!status) return "Checking…";
  if (!status.connected) return NOT_CONNECTED_HELP;
  return [status.site, status.accountEmail].filter(Boolean).join(" · ") || "Connected";
};

/** Connected without Jira write (logged in before it was asked for): Reconnect grants it. */
const pillFor = (status: JiraConnection): string => {
  if (!status.connected) return "Not connected";
  return status.jiraWrite ? "Connected" : "Read only";
};

/**
 * Settings → Jira: Tracewise's own Atlassian login. Connect opens Atlassian's consent page in your browser
 * (the server does it); the row updates by itself when you come back (`jira` app event).
 */
export const JiraPanel = (): ReactElement => {
  const status = useJiraConnection().data;
  const connect = useConnectJira();
  const disconnect = useDisconnectJira();
  const [disconnecting, setDisconnecting] = useState(false);
  const connected = status?.connected === true;
  const error = connect.error ?? disconnect.error;

  return (
    <Panel title="Jira" className="settings-group">
      <Setting
        title="Atlassian login"
        help={helpFor(status)}
        note={
          error
            ? { tone: "err", text: errorText(error) }
            : status?.error
              ? { tone: "err", text: status.error }
              : null
        }
      >
        {() => (
          <>
            {status ? (
              <Pill tone={connected ? "ok" : "neutral"} dot>
                {pillFor(status)}
              </Pill>
            ) : null}
            <Button
              size="sm"
              icon={connected ? "refresh-cw" : "plus"}
              busy={connect.isPending}
              onClick={() => {
                connect.mutate();
              }}
            >
              {connected ? "Reconnect" : "Connect"}
            </Button>
            {connected ? (
              <Button
                variant={disconnecting ? "danger" : "ghost"}
                size="sm"
                icon="trash-2"
                aria-label={disconnecting ? "Confirm disconnecting Jira" : "Disconnect Jira"}
                busy={disconnect.isPending}
                onClick={() => {
                  if (!disconnecting) {
                    setDisconnecting(true);
                    return;
                  }
                  disconnect.mutate(undefined, {
                    onSettled: () => {
                      setDisconnecting(false);
                    },
                  });
                }}
              >
                {disconnecting ? "Disconnect" : undefined}
              </Button>
            ) : null}
          </>
        )}
      </Setting>
    </Panel>
  );
};
