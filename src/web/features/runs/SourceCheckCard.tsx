import type { ReactElement } from "react";
import type { SourceCheckAction, SourceCheckOutcome } from "../../../shared/schemas/source-health.js";
import { errorText } from "../../shared/api/http.js";
import { useAnswerSourceCheck, useTimeZone } from "../../shared/api/queries.js";
import { clockTime } from "../../shared/lib/format.js";
import type { Tone } from "../../shared/lib/status.js";
import { Button } from "../../shared/ui/Button.js";
import { Icon } from "../../shared/ui/Icon.js";
import { InlineNote } from "../../shared/ui/InlineNote.js";
import { Pill } from "../../shared/ui/Pill.js";
import type { ChatItem } from "./conversation.js";

type SourcesItem = Extract<ChatItem, { kind: "sources" }>;

/** How the question ended (lookup map). */
const OUTCOME: Readonly<Record<SourceCheckOutcome, { readonly tone: Tone; readonly label: string }>> = {
  reachable: { tone: "ok", label: "Reachable" },
  continued: { tone: "neutral", label: "Continued without" },
  timedOut: { tone: "neutral", label: "Continued without (Auto)" },
};

const ACTIONS: readonly {
  readonly action: SourceCheckAction;
  readonly label: string;
  readonly variant: "primary" | "quiet";
}[] = [
  { action: "retry", label: "Retry", variant: "primary" },
  { action: "continue", label: "Continue without", variant: "quiet" },
];

/** "Can't reach: Parallel Dev (server)" before triage: fix your network and Retry, or Continue without it. */
export const SourceCheckCard = ({
  item,
  runId,
}: {
  readonly item: SourcesItem;
  readonly runId: string;
}): ReactElement => {
  const answer = useAnswerSourceCheck(runId);
  const timeZone = useTimeZone();
  const names = item.sources.map((source) => `${source.name} (${source.kind})`).join(", ");
  const hints = item.sources.flatMap((source) =>
    source.networkHint ? [`${source.name}: ${source.networkHint}`] : [],
  );
  const waiting = item.outcome === null;
  return (
    <article className="card source-card" aria-label="Unreachable data sources">
      <header className="row">
        <Icon name="unplug" className="source-icon" />
        <h2 className="grow">Can't reach: {names}</h2>
        {waiting ? (
          <Pill tone="warn" dot>
            Waiting for you
          </Pill>
        ) : (
          <Pill tone={OUTCOME[item.outcome].tone}>{OUTCOME[item.outcome].label}</Pill>
        )}
      </header>
      <p className="muted">
        {item.sources.map((source) => source.code).join(", ")} · often your VPN or network, not the server.
      </p>
      {hints.map((hint) => (
        <p key={hint} className="muted">
          {hint}
        </p>
      ))}
      {waiting ? (
        <div className="row">
          {ACTIONS.map(({ action, label, variant }) => (
            <Button
              key={action}
              variant={variant}
              busy={answer.isPending && answer.variables === action}
              disabled={answer.isPending}
              onClick={() => {
                answer.mutate(action);
              }}
            >
              {label}
            </Button>
          ))}
          <span className="muted">
            {item.autoContinueAt
              ? `Check your VPN or network. Auto continues at ${clockTime(item.autoContinueAt, timeZone)}.`
              : "Check your VPN or network, then Retry."}
          </span>
          <InlineNote note={answer.error ? { tone: "err", text: errorText(answer.error) } : null} />
        </div>
      ) : null}
    </article>
  );
};
