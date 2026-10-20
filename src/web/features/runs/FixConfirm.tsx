import type { ReactElement } from "react";
import type { FixPreviewRepo, RunDetail } from "../../../shared/schemas/api.js";
import { type RcaReport, codeChanges, fixBlockReason } from "../../../shared/schemas/rca.js";
import { errorText } from "../../shared/api/http.js";
import { useFixPreview, useFixRun } from "../../shared/api/queries.js";
import { Button } from "../../shared/ui/Button.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { Icon } from "../../shared/ui/Icon.js";
import { Pill } from "../../shared/ui/Pill.js";

/** Fix it's confirmation, shared by the RCA tab's button and the chat's `/fix`: both ask first, the same way. */

const FIXABLE: ReadonlySet<RcaReport["fix"]["status"]> = new Set(["proposed", "partial"]);

/**
 * "Fix it" shows on a finished run whose RCA still has a code change to apply in a repo that was investigated. It is
 * off, with the reason, when the RCA is inconclusive or low-confidence (`fixBlockReason`, shared with the server).
 */
export const fixAvailability = (run: RunDetail): { readonly blocked: string | null } | null => {
  const rca = run.rca;
  if (run.status !== "succeeded" || !rca || !FIXABLE.has(rca.fix.status)) return null;
  const proposed = new Set(codeChanges(rca).map((change) => change.repoId));
  const fixable = run.investigations.some(
    (inv) => proposed.has(inv.repoId) && inv.status === "completed" && inv.sessionId,
  );
  return fixable ? { blocked: fixBlockReason(rca) } : null;
};

/** One repo Fix it will edit: its branch, and a warning for work of yours that isn't committed or pushed. */
const FixRepoRow = ({ repo }: { readonly repo: FixPreviewRepo }): ReactElement => {
  const warnings = repo.git
    ? [
        ...(repo.uncommitted > 0
          ? [`${String(repo.uncommitted)} uncommitted file${repo.uncommitted === 1 ? "" : "s"}`]
          : []),
        ...(repo.unpushed
          ? [`${String(repo.unpushed)} unpushed commit${repo.unpushed === 1 ? "" : "s"}`]
          : []),
      ]
    : ["Not a git repository: no diff afterwards"];
  return (
    <li className="fix-confirm-repo">
      <Icon name="git-branch" size={14} />
      <b className="mono">{repo.repoId}</b>
      {repo.branch ? <span className="muted mono">{repo.branch}</span> : null}
      {warnings.map((warning) => (
        <Pill key={warning} tone="warn">
          {warning}
        </Pill>
      ))}
    </li>
  );
};

/** Fix it's confirmation: which repos it edits, and what of yours is already in them. */
export const FixConfirm = ({
  run,
  open,
  onClose,
}: {
  readonly run: RunDetail;
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactElement => {
  const preview = useFixPreview(run.id, open);
  const fix = useFixRun(run.id);
  const repos = preview.data?.repos ?? [];
  const failure = preview.error ?? fix.error;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Fix it?"
      description="Agents edit these repos; nothing is committed or pushed."
      width="sm"
      fitContent
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="wrench"
            busy={fix.isPending}
            disabled={!preview.data}
            onClick={() => {
              fix.mutate(undefined, { onSuccess: onClose });
            }}
          >
            Fix it
          </Button>
        </>
      }
    >
      {preview.isPending ? <p className="muted">Reading the repos…</p> : null}
      <ul className="fix-confirm">
        {repos.map((repo) => (
          <FixRepoRow key={repo.repoId} repo={repo} />
        ))}
      </ul>
      {failure ? <p className="field-error">{errorText(failure)}</p> : null}
    </Dialog>
  );
};
