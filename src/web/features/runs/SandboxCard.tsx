import type { ReactElement } from "react";
import { errorText } from "../../shared/api/http.js";
import { useChooseSandbox } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Pill } from "../../shared/ui/Pill.js";
import { InlineNote } from "../../shared/ui/InlineNote.js";
import type { ChatItem } from "./conversation.js";

type SandboxItem = Extract<ChatItem, { kind: "sandbox" }>;

const ANSWER_LABEL: Readonly<Record<"true" | "false", string>> = {
  true: "Yes, use the sandbox",
  false: "No sandbox",
};

/** "Run with Claude Code's sandbox?" with your last answer pre-selected and a one-line recommendation (PLAN §14). */
export const SandboxCard = ({
  item,
  runId,
}: {
  readonly item: SandboxItem;
  readonly runId: string;
}): ReactElement => {
  const choose = useChooseSandbox(runId);
  const answer = (enabled: boolean): void => {
    choose.mutate(enabled);
  };
  return (
    <article className="card sandbox-card" aria-label="Sandbox question">
      <header className="row">
        <Icon name="shield-check" className="sandbox-icon" />
        <h2 className="grow">Run with Claude Code's sandbox?</h2>
        {item.chosen === null ? (
          <Pill tone="warn" dot>
            Waiting for you
          </Pill>
        ) : (
          <Pill tone={item.chosen ? "ok" : "neutral"}>{item.chosen ? "Sandbox on" : "Sandbox off"}</Pill>
        )}
      </header>
      <p className="muted">
        <b>Recommended: {item.recommended ? "yes" : "no"}.</b> {item.reason}
      </p>
      {item.chosen === null ? (
        <div className="row">
          {[item.preselected, !item.preselected].map((enabled) => (
            <Button
              key={String(enabled)}
              variant={enabled === item.preselected ? "primary" : "quiet"}
              busy={choose.isPending && choose.variables === enabled}
              disabled={choose.isPending}
              onClick={() => {
                answer(enabled);
              }}
            >
              {ANSWER_LABEL[enabled ? "true" : "false"]}
            </Button>
          ))}
          <span className="muted">Pre-selected: your last answer for this project.</span>
          <InlineNote note={choose.error ? { tone: "err", text: errorText(choose.error) } : null} />
        </div>
      ) : null}
    </article>
  );
};
