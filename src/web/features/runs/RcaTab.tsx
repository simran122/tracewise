import { Link } from "@tanstack/react-router";
import { type ReactElement, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { errorText, requestText } from "../../shared/api/http.js";
import { copyFetchedText } from "../../shared/lib/clipboard.js";
import { Button } from "../../shared/ui/Button.js";
import { InlineNote, useNote } from "../../shared/ui/InlineNote.js";
import type { RunDetail } from "../../../shared/schemas/api.js";
import { type RcaReport, parseCodeLocation } from "../../../shared/schemas/rca.js";
import { FIX_OUTCOME_LABEL, type FixOutcome } from "../../../shared/schemas/fix.js";
import { useTimeZone } from "../../shared/api/queries.js";
import type { Tone } from "../../shared/lib/status.js";
import { agentMeta, leadAgent } from "../../shared/lib/agents.js";
import { cx } from "../../shared/lib/cx.js";
import { dateTime, hourMinute, zoneName } from "../../shared/lib/format.js";
import {
  CONFIDENCE_TONE,
  FIX_STATUS_TONE,
  RCA_VERDICT,
  RUN_STATUS,
  SEVERITY_TONE,
} from "../../shared/lib/status.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { BrandLogo } from "../../shared/ui/BrandLogo.js";
import { CopyChip } from "../../shared/ui/CopyChip.js";
import { Icon } from "../../shared/ui/Icon.js";
import type { IconName } from "../../shared/ui/icons.js";
import { EmptyState, Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { InlineMarkdown } from "../../shared/ui/Markdown.js";
import { DraftToJira } from "./DraftToJira.js";
import { FixConfirm, fixAvailability } from "./FixConfirm.js";
import { collectEvidence } from "./evidence.js";
import { EvidenceCard, type EvidenceOrigins, useEvidenceOrigins } from "./EvidenceCard.js";
import { KEY_EVIDENCE, impactStart, rcaRepoIds, timelineRows, verdictState } from "./rca-view.js";

/** A section of the RCA: a line icon and a heading, in a fixed scan order. */
const Section = ({
  icon,
  title,
  aside,
  children,
}: {
  readonly icon: IconName;
  readonly title: string;
  /** A count, a status pill or a link beside the heading. */
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}): ReactElement => (
  <section className="doc-section" aria-label={title}>
    <header className="doc-section-head">
      <Icon name={icon} size={16} />
      <h2>{title}</h2>
      {aside}
    </header>
    {children}
  </section>
);

/** A long, secondary list as a section heading that collapses: same icon, title and count as the others. */
const Folded = ({
  icon,
  title,
  count,
  children,
}: {
  readonly icon: IconName;
  readonly title: string;
  readonly count: number;
  readonly children: ReactNode;
}): ReactElement | null => {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  if (count === 0) return null;
  return (
    <div className="folded">
      <button
        type="button"
        className="folded-row"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon name={icon} size={16} />
        <span className="folded-title">{title}</span>
        <span className="count">{count}</span>
        <Icon name="chevron-down" size={16} className="folded-chevron" />
      </button>
      <div id={bodyId} className="folded-body" hidden={!open}>
        {children}
      </div>
    </div>
  );
};

const Bullets = ({ items }: { readonly items: readonly string[] }): ReactElement | null =>
  items.length === 0 ? null : (
    <ul>
      {items.map((item) => (
        <li key={item}>
          <InlineMarkdown>{item}</InlineMarkdown>
        </li>
      ))}
    </ul>
  );

/** Text clamped to four lines, with "Show more" only when it actually overflows. */
const Clamped = ({ text }: { readonly text: string }): ReactElement => {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setOverflows(el.scrollHeight > el.clientHeight + 1);
  }, [text, open]);
  return (
    <>
      <p ref={ref} className={cx(!open && "clamp-4")}>
        <InlineMarkdown>{text}</InlineMarkdown>
      </p>
      {overflows ? (
        <Button
          size="sm"
          variant="ghost"
          className="show-more"
          onClick={() => {
            setOpen(!open);
          }}
        >
          {open ? "Show less" : "Show more"}
          <Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
        </Button>
      ) : null}
    </>
  );
};

/** A repo's stack logo, or a folder when the project doesn't list it. */
const RepoMark = ({
  repoId,
  origins,
}: {
  readonly repoId: string;
  readonly origins: EvidenceOrigins;
}): ReactElement => {
  const stack = origins.repos.get(repoId);
  return stack ? <BrandLogo stack={stack} size={14} /> : <Icon name="folder" size={14} />;
};

const RepoChip = ({
  repoId,
  origins,
}: {
  readonly repoId: string;
  readonly origins: EvidenceOrigins;
}): ReactElement => <CopyChip text={repoId} mark={<RepoMark repoId={repoId} origins={origins} />} />;

const Investigations = ({ run }: { readonly run: RunDetail }): ReactElement => (
  <Section icon="compass" title="Who looked where">
    <ul className="list">
      {run.investigations.map((inv) => {
        const meta = agentMeta(inv.specialist);
        return (
          <li key={inv.repoId} className="list-item">
            <AgentIcon agent={meta} />
            <div className="grow">
              <div className="row">
                <b>{meta.name}</b>
                <span className="muted mono">{inv.repoId}</span>
              </div>
              <p className="muted" title={inv.findings?.summary ?? inv.failure ?? inv.focus}>
                {inv.findings?.summary ?? inv.failure ?? inv.focus}
              </p>
            </div>
            {inv.findings ? (
              <Pill tone={CONFIDENCE_TONE[inv.findings.confidence]}>{inv.findings.confidence}</Pill>
            ) : (
              <Pill>{inv.status}</Pill>
            )}
          </li>
        );
      })}
    </ul>
  </Section>
);

const CopyMarkdown = ({ runId }: { readonly runId: string }): ReactElement => {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useNote();
  const copy = (): void => {
    setBusy(true);
    copyFetchedText(() => requestText(`/api/runs/${encodeURIComponent(runId)}/rca.md`))
      .then(() => {
        setNote({ tone: "ok", text: "Copied" });
      })
      .catch((error: unknown) => {
        setNote({ tone: "err", text: `Couldn't copy: ${errorText(error)}` });
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <span className="row">
      <InlineNote note={note} />
      <Button size="sm" variant="quiet" icon="copy" busy={busy} onClick={copy}>
        Copy as Markdown
      </Button>
    </span>
  );
};

/** Fix it, or "Fix again" after a partial fix. Off with a reason: described on the button, shown below the actions. */
const FixIt = ({
  run,
  blocked,
  reasonId,
}: {
  readonly run: RunDetail;
  readonly blocked: string | null;
  readonly reasonId: string;
}): ReactElement => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="primary"
        icon="wrench"
        disabled={blocked !== null}
        title={blocked ?? undefined}
        aria-describedby={blocked ? reasonId : undefined}
        onClick={() => {
          setOpen(true);
        }}
      >
        {run.rca?.fix.status === "partial" ? "Fix again" : "Fix it"}
      </Button>
      <FixConfirm
        run={run}
        open={open}
        onClose={() => {
          setOpen(false);
        }}
      />
    </>
  );
};

const FIX_TONE: Readonly<Record<FixOutcome, Tone>> = {
  applied: "ok",
  partial: "warn",
  failed: "err",
  notNeeded: "neutral",
};

/** Each repo's latest fix: outcome, what changed, how to undo it. The diffs are on the Changes tab. */
const FixReports = ({ run }: { readonly run: RunDetail }): ReactElement | null => {
  const fixed = run.investigations.flatMap((inv) => (inv.fix ? [inv.fix] : []));
  if (fixed.length === 0) return null;
  return (
    <ul className="fix-reports">
      {fixed.map((fix) => (
        <li key={fix.repoId} className="stack">
          <span className="row">
            <b className="mono">{fix.repoId}</b>
            <Pill tone={FIX_TONE[fix.outcome]}>{FIX_OUTCOME_LABEL[fix.outcome]}</Pill>
            <span className="muted">
              {fix.filesChanged.length === 1 ? "1 file" : `${String(fix.filesChanged.length)} files`}
            </span>
          </span>
          <p>
            <InlineMarkdown>{fix.summary}</InlineMarkdown>
          </p>
          <Bullets items={fix.rollback.map((step) => `Undo: ${step}`)} />
          <Bullets items={fix.risks.map((risk) => `Risk: ${risk}`)} />
          <Bullets items={fix.preExistingFailures.map((failure) => `Failing before the fix: ${failure}`)} />
          <Bullets items={fix.remaining.map((step) => `Left to do: ${step}`)} />
        </li>
      ))}
    </ul>
  );
};

/** The answer first: verdict pills, title, the one-sentence root cause and where it is, the facts, the summary. */
const SummaryCard = ({
  rca,
  run,
  origins,
  timeZone,
}: {
  readonly rca: RcaReport;
  readonly run: RunDetail;
  readonly origins: EvidenceOrigins;
  readonly timeZone: string;
}): ReactElement => {
  const verdict = RCA_VERDICT[verdictState(rca)];
  const inconclusive = rca.rootCause.kind === "inconclusive";
  const fix = fixAvailability(run);
  const fixReasonId = useId();
  const start = impactStart(rca.impact.since);
  const repoIds = rcaRepoIds(run);
  return (
    <Panel className="rca-summary">
      <div className="row">
        <Pill tone={SEVERITY_TONE[rca.impact.severity]}>{rca.impact.severity.toUpperCase()}</Pill>
        <Pill tone={CONFIDENCE_TONE[rca.confidence]}>{rca.confidence} confidence</Pill>
        {inconclusive ? (
          <Pill tone="warn">
            <Icon name="circle-help" size={13} />
            Inconclusive
          </Pill>
        ) : (
          <span title={rca.verification?.note ?? "The independent check didn't run for this RCA"}>
            <Pill tone={verdict.tone}>
              <Icon name={verdict.icon} size={13} />
              {verdict.label}
            </Pill>
          </span>
        )}
        <span className="doc-actions">
          <CopyMarkdown runId={run.id} />
          <DraftToJira run={run} />
          {fix ? <FixIt run={run} blocked={fix.blocked} reasonId={fixReasonId} /> : null}
        </span>
      </div>
      {fix?.blocked ? (
        <p id={fixReasonId} className="muted fix-blocked-note">
          {fix.blocked}
        </p>
      ) : null}
      <h2 className="doc-title">{rca.title}</h2>
      {rca.revisedFromChat ? (
        <p className="muted rca-revised" title={rca.revisedFromChat.whatChanged.join("\n")}>
          Updated from chat · {hourMinute(rca.revisedFromChat.at, timeZone)}
        </p>
      ) : null}
      {inconclusive ? (
        // No root cause to point at: what blocked the conclusion instead.
        <p className="rca-blocked">
          <InlineMarkdown>{rca.rootCause.summary ?? rca.rootCause.mechanism}</InlineMarkdown>
        </p>
      ) : (
        <div className="rca-verdict">
          <Icon name="crosshair" size={16} />
          <div className="rca-verdict-text">
            <span className="doc-label">Root cause</span>
            {rca.rootCause.summary ? (
              <p className="rca-verdict-statement">
                <InlineMarkdown>{rca.rootCause.summary}</InlineMarkdown>
              </p>
            ) : (
              // Older RCAs have no one-line summary: the mechanism's first lines; the full text is in Root cause below.
              <p className="clamp-2">
                <InlineMarkdown>{rca.rootCause.mechanism}</InlineMarkdown>
              </p>
            )}
            <RootCauseLocation location={rca.rootCause.location} />
          </div>
        </div>
      )}
      <div className="rca-facts">
        <span>
          <Icon name="server" size={14} />
          <b>{rca.impact.environment}</b>
        </span>
        {start?.kind === "instant" ? (
          <span>
            <Icon name="clock" size={14} />
            Started <b>{dateTime(start.at, timeZone)}</b>
          </span>
        ) : null}
        {repoIds.length > 0 ? (
          <span className="rca-repos">
            <Icon name="git-branch" size={14} />
            {repoIds.map((repoId) => (
              <RepoChip key={repoId} repoId={repoId} origins={origins} />
            ))}
          </span>
        ) : null}
      </div>
      <Clamped text={rca.summary} />
    </Panel>
  );
};

/**
 * Where the root cause is: a file pointer that copies, only when it really is repo:path[:line]. Older RCAs may hold
 * prose here (an operational cause): shown as plain text, without the file icon or copy.
 */
const RootCauseLocation = ({ location }: { readonly location: string }): ReactElement | null => {
  if (parseCodeLocation(location))
    return <CopyChip text={location} mark={<Icon name="file-code" size={13} />} />;
  return location.trim() ? <p className="muted rca-location-text">{location}</p> : null;
};

/** A start the agent described in words (not an exact time): shown as written, under the impact. */
const ImpactStartText = ({ since }: { readonly since: string | undefined }): ReactElement | null => {
  const start = impactStart(since);
  return start?.kind === "text" ? <p className="muted">Started: {start.text}</p> : null;
};

const Timeline = ({
  rca,
  timeZone,
}: {
  readonly rca: RcaReport;
  readonly timeZone: string;
}): ReactElement => (
  <Section
    icon="clock"
    title="Timeline"
    aside={<span className="muted section-note">{zoneName(timeZone)}</span>}
  >
    <ol className="timeline">
      {timelineRows(rca.timeline, timeZone).flatMap((row) => [
        ...(row.day
          ? [
              <li key={`d${row.key}`} className="timeline-day">
                {row.day}
              </li>,
            ]
          : []),
        <li key={row.key} className="timeline-row">
          <span className="timeline-time" title={row.at ?? undefined}>
            {row.time ?? "—"}
            {row.gap ? <span className="timeline-gap">{row.gap}</span> : null}
          </span>
          <span className="timeline-rail" aria-hidden="true" />
          <span className="timeline-event">
            <InlineMarkdown>{row.event}</InlineMarkdown>
          </span>
        </li>,
      ])}
    </ol>
  </Section>
);

const KeyEvidence = ({
  run,
  origins,
  timeZone,
}: {
  readonly run: RunDetail;
  readonly origins: EvidenceOrigins;
  readonly timeZone: string;
}): ReactElement | null => {
  const rows = collectEvidence(run);
  if (rows.length === 0) return null;
  return (
    <Section
      icon="file-text"
      title="Key evidence"
      aside={
        <>
          <span className="count">{`${Math.min(KEY_EVIDENCE, rows.length)} of ${rows.length}`}</span>
          <Link
            to="/runs/$runId"
            params={{ runId: run.id }}
            search={{ tab: "evidence" }}
            className="btn btn-ghost btn-sm section-link"
          >
            All evidence
            <Icon name="arrow-right" size={14} />
          </Link>
        </>
      }
    >
      {rows.slice(0, KEY_EVIDENCE).map((row) => (
        <EvidenceCard key={row.key} row={row} origins={origins} timeZone={timeZone} />
      ))}
    </Section>
  );
};

const Fix = ({
  rca,
  run,
  origins,
}: {
  readonly rca: RcaReport;
  readonly run: RunDetail;
  readonly origins: EvidenceOrigins;
}): ReactElement => (
  <Section
    icon="wrench"
    title="Fix"
    aside={<Pill tone={FIX_STATUS_TONE[rca.fix.status]}>{rca.fix.status}</Pill>}
  >
    {rca.fix.changes.length === 0 ? <p className="muted">No fix proposed.</p> : null}
    {rca.fix.changes.map((change) => (
      <div key={`${change.repoId}${change.description}`} className="fix-change">
        <RepoChip repoId={change.repoId} origins={origins} />
        <p>
          <InlineMarkdown>{change.description}</InlineMarkdown>
        </p>
      </div>
    ))}
    <FixReports run={run} />
    {rca.fix.verification.length > 0 ? (
      <>
        <span className="doc-label">Verify by</span>
        <ul className="check-list">
          {rca.fix.verification.map((step) => (
            <li key={step}>
              <Icon name="circle-dashed" size={14} />
              <span>
                <InlineMarkdown>{step}</InlineMarkdown>
              </span>
            </li>
          ))}
        </ul>
      </>
    ) : null}
    {rca.verification ? (
      <p className="verdict-note">
        <Pill tone={RCA_VERDICT[verdictState(rca)].tone}>{RCA_VERDICT[verdictState(rca)].label}</Pill>{" "}
        <InlineMarkdown>{rca.verification.note}</InlineMarkdown>
      </p>
    ) : null}
  </Section>
);

const Report = ({ rca, run }: { readonly rca: RcaReport; readonly run: RunDetail }): ReactElement => {
  const timeZone = useTimeZone();
  const origins = useEvidenceOrigins(run.projectId);
  return (
    <article className="doc">
      <SummaryCard rca={rca} run={run} origins={origins} timeZone={timeZone} />
      <Section icon="crosshair" title="Root cause">
        <p>
          <InlineMarkdown>{rca.rootCause.mechanism}</InlineMarkdown>
        </p>
        {rca.contributingFactors.length > 0 ? (
          <>
            <span className="doc-label">Contributing</span>
            <Bullets items={rca.contributingFactors} />
          </>
        ) : null}
      </Section>
      <KeyEvidence run={run} origins={origins} timeZone={timeZone} />
      <Timeline rca={rca} timeZone={timeZone} />
      <Section icon="activity" title="Impact">
        <p>
          <InlineMarkdown>{rca.impact.affected}</InlineMarkdown>
        </p>
        <ImpactStartText since={rca.impact.since} />
      </Section>
      <Fix rca={rca} run={run} origins={origins} />
      <Section icon="terminal" title="Reproduction">
        <ol>
          {rca.reproduction.steps.map((step) => (
            <li key={step}>
              <InlineMarkdown>{step}</InlineMarkdown>
            </li>
          ))}
        </ol>
        {rca.reproduction.notes ? (
          <p className="muted">
            <InlineMarkdown>{rca.reproduction.notes}</InlineMarkdown>
          </p>
        ) : null}
      </Section>
      {rca.prevention.length > 0 ? (
        <Section icon="shield-check" title="Prevention">
          <Bullets items={rca.prevention} />
        </Section>
      ) : null}
      {rca.openQuestions.length > 0 ? (
        <Section
          icon="messages-square"
          title="Open questions"
          aside={<span className="count">{rca.openQuestions.length}</span>}
        >
          <Bullets items={rca.openQuestions} />
        </Section>
      ) : null}
      {rca.ruledOut.length + rca.evidenceGaps.length + rca.related.length > 0 ? (
        <section className="doc-section folded-group" aria-label="Ruled out, evidence gaps and related">
          <Folded icon="circle-x" title="Ruled out" count={rca.ruledOut.length}>
            <ul className="ruled-out">
              {rca.ruledOut.map((item) => (
                <li key={item.hypothesis}>
                  <b>
                    <InlineMarkdown>{item.hypothesis}</InlineMarkdown>
                  </b>{" "}
                  —{" "}
                  <span className="muted">
                    <InlineMarkdown>{item.how}</InlineMarkdown>
                  </span>
                </li>
              ))}
            </ul>
          </Folded>
          <Folded icon="circle-help" title="Evidence gaps" count={rca.evidenceGaps.length}>
            <Bullets items={rca.evidenceGaps} />
          </Folded>
          <Folded icon="link" title="Related" count={rca.related.length}>
            <Bullets items={rca.related} />
          </Folded>
        </section>
      ) : null}
      {run.investigations.length > 0 ? <Investigations run={run} /> : null}
    </article>
  );
};

export const RcaTab = ({ run }: { readonly run: RunDetail }): ReactElement => (
  <div className="tab-scroll">
    <div className="rca-layout">
      {run.rca ? (
        <Report rca={run.rca} run={run} />
      ) : (
        <EmptyState
          title={run.failure ? "No RCA: the run did not finish" : "The RCA isn't ready yet"}
          art={
            run.failure ? (
              <Icon name="triangle-alert" size={28} />
            ) : (
              <AgentIcon agent={leadAgent} size={30} working />
            )
          }
        >
          {run.failure ??
            `${RUN_STATUS[run.status].label}. The Lead writes the RCA after every repo investigation finishes.`}
        </EmptyState>
      )}
    </div>
  </div>
);
