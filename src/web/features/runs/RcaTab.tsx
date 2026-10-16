import { type ReactElement, type ReactNode, useState } from "react";
import { errorText, requestText } from "../../shared/api/http.js";
import { copyFetchedText } from "../../shared/lib/clipboard.js";
import { Button } from "../../shared/ui/Button.js";
import { InlineNote, useNote } from "../../shared/ui/InlineNote.js";
import type { RunDetail } from "../../../shared/schemas/api.js";
import type { RcaReport } from "../../../shared/schemas/rca.js";
import { agentMeta, leadAgent } from "../../shared/lib/agents.js";
import { CONFIDENCE_TONE, RUN_STATUS, SEVERITY_TONE } from "../../shared/lib/status.js";
import { AgentIcon } from "../../shared/ui/AgentIcon.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, Panel } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";

const Section = ({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}): ReactElement => (
  <section className="doc-section">
    <h2 className="label">{title}</h2>
    {children}
  </section>
);

const Bullets = ({ items }: { readonly items: readonly string[] }): ReactElement | null =>
  items.length === 0 ? null : (
    <ul>
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );

const Investigations = ({ run }: { readonly run: RunDetail }): ReactElement => (
  <Panel title="Who looked where" className="rca-side">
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
  </Panel>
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

const Report = ({ rca, runId }: { readonly rca: RcaReport; readonly runId: string }): ReactElement => (
  <article className="doc">
    <header className="stack">
      <div className="row">
        <Pill tone={SEVERITY_TONE[rca.impact.severity]}>{rca.impact.severity.toUpperCase()}</Pill>
        <Pill tone={CONFIDENCE_TONE[rca.confidence]}>{rca.confidence} confidence</Pill>
        <Pill>fix {rca.fix.status}</Pill>
        <span className="grow" />
        <CopyMarkdown runId={runId} />
      </div>
      <h2 className="doc-title">{rca.title}</h2>
      <p>{rca.summary}</p>
    </header>
    <Section title="Root cause">
      <p className="mono root-cause">{rca.rootCause.location}</p>
      <p>{rca.rootCause.mechanism}</p>
    </Section>
    <Section title="Impact">
      <dl className="facts">
        <dt>Environment</dt>
        <dd>{rca.impact.environment}</dd>
        <dt>Affected</dt>
        <dd>{rca.impact.affected}</dd>
        {rca.impact.since ? (
          <>
            <dt>Since</dt>
            <dd>{rca.impact.since}</dd>
          </>
        ) : null}
      </dl>
    </Section>
    <Section title="Timeline">
      <ol className="timeline">
        {rca.timeline.map((entry) => (
          <li key={`${entry.at ?? ""}${entry.event}`}>
            {entry.at ? <span className="mono muted">{entry.at}</span> : null} {entry.event}
          </li>
        ))}
      </ol>
    </Section>
    <Section title="Reproduction">
      <ol>
        {rca.reproduction.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {rca.reproduction.notes ? <p className="muted">{rca.reproduction.notes}</p> : null}
    </Section>
    {rca.contributingFactors.length > 0 ? (
      <Section title="Contributing factors">
        <Bullets items={rca.contributingFactors} />
      </Section>
    ) : null}
    <Section title="Fix">
      <Bullets items={rca.fix.changes.map((change) => `${change.repoId}: ${change.description}`)} />
      {rca.fix.verification.length > 0 ? (
        <>
          <p className="muted">Verify by:</p>
          <Bullets items={rca.fix.verification} />
        </>
      ) : null}
    </Section>
    <Section title="Prevention">
      <Bullets items={rca.prevention} />
    </Section>
    {rca.ruledOut.length > 0 ? (
      <Section title="Ruled out">
        <ul>
          {rca.ruledOut.map((item) => (
            <li key={item.hypothesis}>
              <b>{item.hypothesis}</b> — <span className="muted">{item.how}</span>
            </li>
          ))}
        </ul>
      </Section>
    ) : null}
    {rca.evidenceGaps.length > 0 ? (
      <Section title="Evidence gaps">
        <Bullets items={rca.evidenceGaps} />
      </Section>
    ) : null}
    {rca.openQuestions.length > 0 ? (
      <Section title="Open questions">
        <Bullets items={rca.openQuestions} />
      </Section>
    ) : null}
    {rca.related.length > 0 ? (
      <Section title="Related">
        <Bullets items={rca.related} />
      </Section>
    ) : null}
  </article>
);

export const RcaTab = ({ run }: { readonly run: RunDetail }): ReactElement => (
  <div className="tab-scroll">
    <div className="rca-layout">
      {run.rca ? (
        <Report rca={run.rca} runId={run.id} />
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
      {run.investigations.length > 0 ? <Investigations run={run} /> : null}
    </div>
  </div>
);
