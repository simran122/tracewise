import { Link } from "@tanstack/react-router";
import { type ReactElement, useState } from "react";
import { agentMeta, userAgent } from "../../shared/lib/agents.js";
import { cx } from "../../shared/lib/cx.js";
import { clockTime } from "../../shared/lib/format.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { Icon } from "../../shared/ui/Icon.js";
import type { IconName } from "../../shared/ui/icons.js";
import { Markdown } from "../../shared/ui/Markdown.js";
import { ApprovalCard } from "../approvals/ApprovalCard.js";
import type { ChatItem, NoticeTone, StepStatus, ToolStep } from "./conversation.js";
import { toolLabel } from "./conversation.js";
import { SandboxCard } from "./SandboxCard.js";

type Item<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;

interface RowContext {
  readonly runId: string;
  readonly timeZone: string;
}

const Sender = ({ agent, to }: { readonly agent: string; readonly to?: string | null }): ReactElement => {
  const meta = agentMeta(agent);
  return (
    <div className="sender">
      <AgentIcon agent={meta} size={18} />
      <b>{meta.name}</b>
      {to ? (
        <>
          <span aria-hidden="true">→</span>
          <span className="visually-hidden">to</span>
          <b>{agentMeta(to).name}</b>
        </>
      ) : null}
    </div>
  );
};

const MessageRow = ({
  item,
  ctx,
}: {
  readonly item: Item<"message">;
  readonly ctx: RowContext;
}): ReactElement => (
  <div className={cx("chat-group", item.mine && "chat-mine")}>
    {item.mine ? (
      <div className="sender">
        <b>{userAgent.name}</b>
      </div>
    ) : (
      <Sender agent={item.agent} to={item.toAgent} />
    )}
    <div className="bubble">
      <Markdown>{item.text}</Markdown>
    </div>
    <time className="chat-time" dateTime={item.at}>
      {clockTime(item.at, ctx.timeZone)}
    </time>
  </div>
);

const STEP_MARK: Readonly<
  Record<StepStatus, { readonly icon: IconName; readonly label: string; readonly className: string }>
> = {
  running: { icon: "loader-circle", label: "Running", className: "step-running spin" },
  ok: { icon: "check", label: "Done", className: "step-ok" },
  error: { icon: "triangle-alert", label: "Error", className: "step-error" },
  denied: { icon: "circle-x", label: "Denied", className: "step-denied" },
};

const StepLine = ({ step }: { readonly step: ToolStep }): ReactElement => {
  const [open, setOpen] = useState(false);
  const mark = STEP_MARK[step.status];
  return (
    <li>
      <button
        type="button"
        className="step"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon name={mark.icon} size={15} className={mark.className} label={mark.label} />
        <span className="ellipsis">
          <b>{toolLabel(step.toolName)}</b> <span className="muted">→ {step.target}</span>
        </span>
      </button>
      {open ? (
        <pre className="step-detail">
          {JSON.stringify(step.input, null, 2)}
          {step.result ? `\n\n${step.result}` : ""}
        </pre>
      ) : null}
    </li>
  );
};

const StepsRow = ({ item }: { readonly item: Item<"steps"> }): ReactElement => (
  <div className="chat-group">
    <Sender agent={item.agent} />
    <ul className="bubble checklist" aria-label={`${agentMeta(item.agent).name} tool calls`}>
      {item.steps.map((step) => (
        <StepLine key={step.id} step={step} />
      ))}
    </ul>
  </div>
);

const HandoffRow = ({ item }: { readonly item: Item<"handoff"> }): ReactElement => (
  <div className="handoff" role="separator" aria-label="Hand-off to specialists">
    <span>The Lead handed off to</span>
    {item.agents.map((a) => (
      <span key={a.repoId} className="handoff-agent" title={a.focus}>
        <AgentIcon agent={agentMeta(a.agent)} size={16} />
        <b>{agentMeta(a.agent).name}</b>
        <span className="muted">in {a.repoId}</span>
      </span>
    ))}
  </div>
);

const ApprovalRow = ({ item }: { readonly item: Item<"approval"> }): ReactElement => (
  <div className="chat-group">
    <Sender agent={item.agent} />
    <ApprovalCard
      approvalId={item.approvalId}
      toolName={item.toolName}
      input={item.input}
      reason={item.reason}
      state={item.decision}
      note={item.note}
    />
  </div>
);

const RcaRow = ({ item, ctx }: { readonly item: Item<"rca">; readonly ctx: RowContext }): ReactElement => (
  <div className="chat-group">
    <Sender agent="lead" />
    <article className="card rca-card" aria-label="RCA ready">
      <span className="rca-card-head">
        <Icon name="circle-check" size={16} />
        <span className="grow">
          <span className="label">RCA ready</span>
          <b className="rca-card-title">{item.title}</b>
        </span>
        <Link
          to="/runs/$runId"
          params={{ runId: ctx.runId }}
          search={{ tab: "rca" }}
          className="btn btn-primary btn-sm"
        >
          Open the RCA
        </Link>
      </span>
    </article>
  </div>
);

const SandboxRow = ({
  item,
  ctx,
}: {
  readonly item: Item<"sandbox">;
  readonly ctx: RowContext;
}): ReactElement => (
  <div className="chat-group">
    <Sender agent="lead" />
    <SandboxCard item={item} runId={ctx.runId} />
  </div>
);

const NOTICE_ICONS: Readonly<Record<NoticeTone, IconName>> = {
  err: "triangle-alert",
  neutral: "circle-pause",
  run: "info",
  ok: "check",
  warn: "triangle-alert",
};

const NoticeRow = ({ item }: { readonly item: Item<"notice"> }): ReactElement => (
  <div className={cx("notice", `tone-${item.tone}`)} role="note">
    <Icon name={NOTICE_ICONS[item.tone]} size={15} />
    {item.text}
  </div>
);

/** Item kind → renderer (lookup map, no switch). */
const ROWS: {
  readonly [K in ChatItem["kind"]]: (props: {
    readonly item: Item<K>;
    readonly ctx: RowContext;
  }) => ReactElement;
} = {
  message: MessageRow,
  steps: StepsRow,
  handoff: HandoffRow,
  approval: ApprovalRow,
  sandbox: SandboxRow,
  rca: RcaRow,
  notice: NoticeRow,
};

export const ChatRow = ({
  item,
  ctx,
}: {
  readonly item: ChatItem;
  readonly ctx: RowContext;
}): ReactElement => {
  const Row = ROWS[item.kind] as (props: {
    readonly item: ChatItem;
    readonly ctx: RowContext;
  }) => ReactElement;
  return (
    <div className="chat-row">
      <Row item={item} ctx={ctx} />
    </div>
  );
};

export const TypingRow = (): ReactElement => (
  <div className="chat-row">
    <div className="chat-group">
      <Sender agent="lead" />
      <div className="bubble typing" role="status" aria-label="The Lead is answering">
        <i />
        <i />
        <i />
      </div>
    </div>
  </div>
);
