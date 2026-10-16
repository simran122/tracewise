import type { RunDetail } from "../../../shared/schemas/api.js";
import type { EvidenceItem } from "../../../shared/schemas/rca.js";
import { TRIAGE_AGENT_NAME } from "../../../shared/constants.js";

export interface EvidenceRow {
  readonly key: string;
  readonly agent: string;
  readonly origin: string;
  readonly item: EvidenceItem;
}

/** Every piece of evidence in the run (RCA, triage, each repo), de-duplicated by kind + reference. */
export const collectEvidence = (run: RunDetail): EvidenceRow[] => {
  const rows = new Map<string, EvidenceRow>();
  const add = (agent: string, origin: string, items: readonly EvidenceItem[]): void => {
    for (const item of items) {
      const key = `${item.kind}|${item.source}|${item.reference}`;
      if (!rows.has(key)) rows.set(key, { key, agent, origin, item });
    }
  };
  add(TRIAGE_AGENT_NAME, "RCA", run.rca?.evidence ?? []);
  for (const inv of run.investigations) add(inv.specialist, inv.repoId, inv.findings?.evidence ?? []);
  add(TRIAGE_AGENT_NAME, "Triage", run.triage?.initialEvidence ?? []);
  return [...rows.values()];
};
