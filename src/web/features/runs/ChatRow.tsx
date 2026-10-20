import { Link } from "@tanstack/react-router";
import { CONFIDENCE_TONE, RCA_VERDICT, SEVERITY_TONE } from "../../shared/lib/status.js";
import { Pill } from "../../shared/ui/Pill.js";
import { type ReactElement, useEffect, useState } from "react";
import { agentMeta, userAgent } from "../../shared/lib/agents.js";
import { cx } from "../../shared/lib/cx.js";
import { clockTime, duration } from "../../shared/lib/format.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { Icon } from "../../shared/ui/Icon.js";
import type { IconName } from "../../shared/ui/icons.js";
import { Markdown } from "../../shared/ui/Markdown.js";
import { ApprovalCard } from "../approvals/ApprovalCard.js";
import type {
  ChatItem,
  FindingStage,
  HandoffPurpose,
  NoticeTone,
  StepStatus,
  ToolStep,
} from "./conversation.js";
import { LEAD_LANE, toolLabel, toolSummary } from "./conversation.js";
import type { StopHow } from "../../../shared/schemas/lead.js";
import { parseCodeLocation } from "../../../shared/schemas/rca.js";
import { Menu, type MenuAction } from "../../shared/ui/Menu.js";
import { SandboxCard } from "./SandboxCard.js";
import { SourceCheckCard } from "./SourceCheckCard.js";

type Item<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;

export interface RowContext {
  readonly runId: string;
  readonly timeZone: string;
  /** "Report now" / "Stop" on a working agent's row; absent when nothing can be stopped (the run isn't live). */
  readonly stopAgent?: (repoId: string, how: StopHow) => void;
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
        {step.autoApproved ? (
          <span className="step-auto" title="Approved automatically (Auto mode)">
            auto-approved
          </span>
        ) : null}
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

const FAILED: ReadonlySet<StepStatus> = new Set(["error", "denied"]);

/**
 * A burst of tool calls is one line, like Claude Code: the step running now, or "Used 8 tools · Chrome ×7, Bash ×1"
 * once they're done. Click to see each step.
 */
const StepsRow = ({ item }: { readonly item: Item<"steps"> }): ReactElement => {
  const [open, setOpen] = useState(false);
  const running = item.steps.findLast((step) => step.status === "running");
  const failed = item.steps.filter((step) => FAILED.has(step.status)).length;
  const count = item.steps.length;
  const icon: IconName = running ? "loader-circle" : failed > 0 ? "triangle-alert" : "check";
  return (
    <div className="chat-group">
      <Sender agent={item.agent} />
      <div className="bubble checklist">
        <button
          type="button"
          className="step"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          <Icon
            name={icon}
            size={15}
            className={running ? "step-running spin" : failed > 0 ? "step-error" : "step-ok"}
          />
          <span className="ellipsis">
            {running ? (
              <>
                <b>{toolLabel(running.toolName)}</b> <span className="muted">→ {running.target}</span>
              </>
            ) : (
              <>
                <b>{count === 1 ? "Used 1 tool" : `Used ${String(count)} tools`}</b>{" "}
                <span className="muted">
                  · {toolSummary(item.steps)}
                  {failed > 0 ? ` · ${String(failed)} failed` : ""}
                </span>
              </>
            )}
          </span>
          <Icon name={open ? "chevron-up" : "chevron-down"} size={14} className="muted" />
        </button>
        {open ? (
          <ul className="step-list" aria-label={`${agentMeta(item.agent).name} tool calls`}>
            {item.steps.map((step) => (
              <StepLine key={step.id} step={step} />
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
};

/** How each hand-off reads (lookup map). */
const HANDOFF_LABEL: Readonly<Record<HandoffPurpose, string>> = {
  investigate: "The Lead handed off to",
  crossCheck: "The Lead asked for a cross-check from",
  fix: "The Lead asked for the fix from",
};

const HandoffRow = ({ item }: { readonly item: Item<"handoff"> }): ReactElement => (
  <div className="handoff" role="separator" aria-label="Hand-off to specialists">
    <span>{HANDOFF_LABEL[item.purpose]}</span>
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
      kind={item.approvalKind}
      jira={
        item.approvalKind === "tool" || item.decision !== "approved"
          ? null
          : item.jiraSend
            ? { state: item.jiraSend.outcome, detail: item.jiraSend.detail }
            : { state: "sending", detail: null }
      }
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
    <article className="card rca-card" aria-label={item.updated ? "RCA updated" : "RCA ready"}>
      <span className="rca-card-head">
        <Icon name="circle-check" size={16} />
        <span className="grow">
          <span className="label">{item.updated ? "RCA updated" : "RCA ready"}</span>
          <b className="rca-card-title">{item.title}</b>
          <span className="rca-card-pills">
            <Pill tone={SEVERITY_TONE[item.severity]}>{item.severity.toUpperCase()}</Pill>
            <Pill tone={CONFIDENCE_TONE[item.confidence]}>{item.confidence} confidence</Pill>
            <Pill tone={RCA_VERDICT[item.verdict].tone}>
              <Icon name={RCA_VERDICT[item.verdict].icon} size={13} />
              {RCA_VERDICT[item.verdict].label}
            </Pill>
          </span>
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

/** How each kind of early answer looks (lookup map). */
const FINDING: Readonly<
  Record<
    FindingStage,
    { readonly icon: IconName; readonly label: (agent: string) => string; readonly tone: string }
  >
> = {
  likely: { icon: "lightbulb", label: () => "Likely cause · verifying", tone: "finding-likely" },
  found: {
    icon: "circle-check",
    label: (agent) => `Found by ${agentMeta(agent).name}`,
    tone: "finding-found",
  },
  clear: {
    icon: "check",
    label: (agent) => `${agentMeta(agent).name} found nothing wrong`,
    tone: "finding-clear",
  },
};

/** The answer as soon as it's known, before the full RCA: one short card. */
const FindingRow = ({ item }: { readonly item: Item<"finding"> }): ReactElement => {
  const view = FINDING[item.stage];
  return (
    <div className="chat-group">
      <Sender agent={item.agent} />
      <article className={cx("card", "finding-card", view.tone)} aria-label={view.label(item.agent)}>
        <Icon name={view.icon} size={16} />
        <span className="grow">
          <span className="label">
            {view.label(item.agent)} · {item.confidence} confidence
          </span>
          <span className="finding-statement">{item.statement}</span>
          {item.location && parseCodeLocation(item.location) ? (
            <code className="finding-location">{item.location}</code>
          ) : item.location ? (
            // Not a code location (an operational cause): plain words, not a file pointer.
            <span className="finding-location muted">{item.location}</span>
          ) : null}
        </span>
      </article>
    </div>
  );
};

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

const SourcesRow = ({
  item,
  ctx,
}: {
  readonly item: Item<"sources">;
  readonly ctx: RowContext;
}): ReactElement => (
  <div className="chat-group">
    <Sender agent="lead" />
    <SourceCheckCard item={item} runId={ctx.runId} />
  </div>
);

/** Seconds since `since`, ticking: a quiet stretch shows as time passing, not as a frozen chat. */
const Elapsed = ({ since }: { readonly since: string }): ReactElement => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return <span className="muted">{duration(Math.max(0, now - Date.parse(since)))}</span>;
};

/** A working agent's own controls (PLAN §8a-bis): it reports what it found now, or it ends at once. */
const agentActions = (repoId: string, stop: (repoId: string, how: StopHow) => void): MenuAction[] => [
  {
    id: "wrapUp",
    label: "Report now",
    icon: "file-text",
    onSelect: () => {
      stop(repoId, "wrapUp");
    },
  },
  {
    id: "stop",
    label: "Stop",
    icon: "square",
    onSelect: () => {
      stop(repoId, "stop");
    },
  },
];

const ActivityRow = ({
  item,
  ctx,
}: {
  readonly item: Item<"activity">;
  readonly ctx: RowContext;
}): ReactElement => (
  <div className="activity" role="status">
    <AgentIcon agent={agentMeta(item.agent)} size={16} working />
    <b>{agentMeta(item.agent).name}</b>
    <span>{item.doing}…</span>
    <Elapsed since={item.since} />
    {ctx.stopAgent && item.lane !== LEAD_LANE ? (
      <Menu label={`${item.lane} agent`} actions={agentActions(item.lane, ctx.stopAgent)} />
    ) : null}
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
  sources: SourcesRow,
  rca: RcaRow,
  finding: FindingRow,
  notice: NoticeRow,
  activity: ActivityRow,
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
