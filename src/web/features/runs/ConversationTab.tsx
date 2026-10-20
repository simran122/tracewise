import { useNavigate } from "@tanstack/react-router";
import { type CSSProperties, type ReactElement, useRef, useState } from "react";
import type { RunDetail } from "../../../shared/schemas/api.js";
import { errorText } from "../../shared/api/http.js";
import {
  useChangeMode,
  useChooseSandbox,
  useDecideApproval,
  useSendMessage,
  useStopAgent,
  useStopMessage,
  useStopRun,
  useTimeZone,
} from "../../shared/api/queries.js";
import { useRunDrafts, useRunEvents } from "../../shared/api/live-stream.js";
import { agentMeta, leadAgent } from "../../shared/lib/agents.js";
import { RUN_MODES } from "../../../shared/constants.js";
import type { StopHow } from "../../../shared/schemas/lead.js";
import { MODE_HELP, MODE_LABELS } from "../../shared/lib/run-modes.js";
import { RUN_STATUS, isLive } from "../../shared/lib/status.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { EmptyState } from "../../shared/ui/Panel.js";
import { SegmentedControl, type SegmentOption } from "../../shared/ui/SegmentedControl.js";
import { VirtualList } from "../../shared/ui/VirtualList.js";
import { ChatRow } from "./ChatRow.js";
import type { CommandActions } from "./commands.js";
import { ChatWidthHandle, useChatWidth } from "./ChatWidth.js";
import { Composer } from "./Composer.js";
import { FixConfirm, fixAvailability } from "./FixConfirm.js";
import {
  type ChatItem,
  EVERY_LANE,
  LEAD_LANE,
  type LocalNote,
  type NoticeTone,
  WAITING_FOR_APPROVAL,
  buildConversation,
  currentActivity,
  draftItems,
  withNotes,
} from "./conversation.js";

const SANDBOX_ANSWERS: Readonly<Record<string, boolean>> = { on: true, yes: true, off: false, no: false };

const ALL_LANES = "all";

const LaneLabel = ({
  agent,
  name,
  waiting = false,
}: {
  readonly agent: string;
  readonly name: string;
  /** This lane is blocked on your approval: show a dot so it reads as "needs you", not "slow". */
  readonly waiting?: boolean;
}): ReactElement => (
  <>
    <AgentIcon agent={agentMeta(agent)} size={14} />
    {name}
    {waiting ? <span className="lane-needs-you" aria-label="waiting for your approval" /> : null}
  </>
);

export const ConversationTab = ({ run }: { readonly run: RunDetail }): ReactElement => {
  const events = useRunEvents(run.id);
  const drafts = useRunDrafts(run.id);
  const timeZone = useTimeZone();
  const send = useSendMessage(run.id);
  const stop = useStopRun();
  const stopAnswer = useStopMessage(run.id);
  const stopAgent = useStopAgent(run.id);
  const decide = useDecideApproval();
  const chooseSandbox = useChooseSandbox(run.id);
  const changeMode = useChangeMode(run.id);
  const [fixOpen, setFixOpen] = useState(false);
  const navigate = useNavigate();
  const [lane, setLane] = useState(ALL_LANES);
  const chatArea = useRef<HTMLDivElement>(null);
  const width = useChatWidth();
  const [notes, setNotes] = useState<readonly LocalNote[]>([]);
  const built = buildConversation(events, { problem: run.problem, at: run.createdAt });
  const items = withNotes(built, notes);
  /** Answers and failures go into the chat where they happened, not into a pop-up. */
  const say = (text: string, tone: NoticeTone = "run"): void => {
    setNotes((current) => [
      ...current,
      { id: `note-${crypto.randomUUID()}`, after: built.length, tone, text },
    ]);
  };
  const fail = (error: unknown): void => {
    say(errorText(error), "err");
  };
  // Who is working now goes last, so a quiet stretch (thinking, writing findings) never looks stuck.
  // A phase's work shows while the run is live; the Lead answering you shows even after the run finished.
  const working = currentActivity(events).filter((entry) => entry.turn || isLive(run.status));
  const answering = working.some((entry) => entry.turn);
  const activity: ChatItem[] = working.map(({ lane: activityLane, ...rest }) => ({
    kind: "activity",
    id: `activity-${activityLane}`,
    lane: activityLane,
    ...rest,
  }));
  // Text still being written shows as it streams in, before the activity line (like Claude Code).
  const visible = [...items, ...draftItems(drafts, working), ...activity];
  const inLane =
    lane === ALL_LANES ? visible : visible.filter((item) => item.lane === lane || item.lane === EVERY_LANE);
  const rows = inLane;
  // Lanes blocked on your approval: their tab gets a "needs you" dot, so a waiting lane never looks merely slow.
  const waitingLanes = new Set(
    working.filter((entry) => entry.doing === WAITING_FOR_APPROVAL).map((entry) => entry.lane),
  );
  const lanes: SegmentOption<string>[] = [
    {
      value: ALL_LANES,
      label: (
        <>
          All
          {waitingLanes.size > 0 ? (
            <span className="lane-needs-you" aria-label="waiting for your approval" />
          ) : null}
        </>
      ),
    },
    { value: LEAD_LANE, label: <LaneLabel agent="lead" name="Lead" waiting={waitingLanes.has(LEAD_LANE)} /> },
    ...run.investigations.map((inv) => ({
      value: inv.repoId,
      label: <LaneLabel agent={inv.specialist} name={inv.repoId} waiting={waitingLanes.has(inv.repoId)} />,
    })),
  ];
  // `/approve` answers the agents' questions only; a Jira draft needs a click on its own card (PLAN §9.3).
  const latestPending = items.findLast(
    (item) => item.kind === "approval" && item.decision === "pending" && item.approvalKind === "tool",
  );

  const decideLatest = (approve: boolean, note?: string): void => {
    if (latestPending?.kind !== "approval") {
      say("Nothing is waiting for approval.");
      return;
    }
    decide.mutate(
      { id: latestPending.approvalId, decision: note ? { approve, note } : { approve } },
      { onError: fail },
    );
  };

  /** One agent: its lane shows what happens next (its report, or "failed: Stopped by you"). */
  const stopOne = (repoId: string, how: StopHow): void => {
    stopAgent.mutate({ repoId, how }, { onError: fail });
  };

  const actions: CommandActions = {
    stop: (repo) => {
      if (!repo) {
        // The chat shows "You stopped this run." when it has stopped.
        stop.mutate(run.id, { onError: fail });
        return;
      }
      if (!run.investigations.some((inv) => inv.repoId === repo)) {
        say(`No agent works in ${repo} in this run.`, "err");
        return;
      }
      stopOne(repo, "stop");
    },
    approve: () => {
      decideLatest(true);
    },
    deny: (reason) => {
      decideLatest(false, reason || undefined);
    },
    openRca: () => {
      void navigate({ to: "/runs/$runId", params: { runId: run.id }, search: { tab: "rca" } });
    },
    sandbox: (answer) => {
      const enabled = SANDBOX_ANSWERS[answer.toLowerCase()];
      if (enabled === undefined) {
        say("Use /sandbox on or /sandbox off.", "err");
        return;
      }
      chooseSandbox.mutate(enabled, { onError: fail });
    },
    mode: (answer) => {
      const mode = RUN_MODES.find((m) => m === answer.toLowerCase());
      if (!mode) {
        say("Use /mode manual or /mode auto.", "err");
        return;
      }
      changeMode.mutate(mode, {
        onSuccess: () => {
          say(`${MODE_LABELS[mode]} mode: ${MODE_HELP[mode]}`);
        },
        onError: fail,
      });
    },
    fix: () => {
      // The same confirmation as the RCA tab's Fix it; the chat shows the hand-off when the fix starts.
      const fix = fixAvailability(run);
      if (!fix) say("There's no fix to apply in this run.", "err");
      else if (fix.blocked) say(fix.blocked, "err");
      else setFixOpen(true);
    },
    status: () => {
      const count = run.investigations.length;
      say(
        `${RUN_STATUS[run.status].label} · ${count} repo ${count === 1 ? "investigation" : "investigations"}`,
      );
    },
  };

  return (
    <div className="conversation" style={{ "--chat-width": `${String(width)}px` } as CSSProperties}>
      {run.investigations.length > 0 ? (
        <div className="lanes">
          <span className="label">Lane</span>
          <SegmentedControl
            label="Conversation lane"
            size="sm"
            options={lanes}
            value={lane}
            onChange={setLane}
          />
        </div>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title="The Lead is getting started"
          art={<AgentIcon agent={leadAgent} size={30} working />}
        >
          Messages appear here live as the Lead triages.
        </EmptyState>
      ) : (
        <div className="chat-area" ref={chatArea}>
          <VirtualList
            items={rows}
            getKey={(item) => item.id}
            label="Conversation"
            className="messages"
            estimateSize={90}
            followOutput
            renderItem={(item) => (
              <ChatRow
                item={item}
                ctx={
                  isLive(run.status)
                    ? { runId: run.id, timeZone, stopAgent: stopOne }
                    : { runId: run.id, timeZone }
                }
              />
            )}
          />
          <ChatWidthHandle area={chatArea} />
        </div>
      )}
      <Composer
        busy={send.isPending}
        onStop={
          answering
            ? () => {
                stopAnswer.mutate(undefined, { onError: fail });
              }
            : undefined
        }
        placeholder={
          RUN_STATUS[run.status].active
            ? "Ask the Lead while it works… (/ for commands)"
            : "Ask the Lead about this run… (/ for commands)"
        }
        actions={actions}
        onSend={(text) => {
          return send.mutateAsync(text).catch((error: unknown) => {
            fail(error);
            throw error;
          });
        }}
        onUnknownCommand={(name) => {
          say(`Unknown command /${name}. Type / to see the commands.`, "err");
        }}
      />
      <FixConfirm
        run={run}
        open={fixOpen}
        onClose={() => {
          setFixOpen(false);
        }}
      />
    </div>
  );
};
