import { type ReactElement, useState } from "react";
import type { InstalledSkill, SkillAgents, SkillFile } from "../../../shared/schemas/skills.js";
import { errorText } from "../../shared/api/http.js";
import {
  useApproveSkillUpdate,
  useChangeSkill,
  useInstallSkill,
  useSkillReview,
  useSkillUpdate,
} from "../../shared/api/skills.js";
import { Button } from "../../shared/ui/Button.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Dialog, DialogError, DialogLoading } from "../../shared/ui/Dialog.js";
import { Icon } from "../../shared/ui/Icon.js";
import { AgentPicker } from "./AgentPicker.js";

const short = (sha: string): string => sha.slice(0, 7);

const sizeLabel = (bytes: number): string =>
  bytes < 1024 ? `${String(bytes)} B` : `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;

/** One bundled file: its name, size and script mark; its text opens on demand (skills can bundle ~100 files). */
const FileRow = ({ file }: { readonly file: SkillFile }): ReactElement => {
  const [open, setOpen] = useState(false);
  return (
    <li className="stack">
      <span className="row">
        {file.script ? <Icon name="shield-alert" size={14} className="skill-script" /> : null}
        <span className="mono grow ellipsis" title={file.path}>
          {file.path}
        </span>
        <span className="muted">
          {file.text === null ? `${sizeLabel(file.size)}, not text` : sizeLabel(file.size)}
        </span>
        {file.text === null ? null : (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={open}
            onClick={() => {
              setOpen(!open);
            }}
          >
            {open ? "Hide" : "Show"}
          </Button>
        )}
      </span>
      {open && file.text !== null ? <CodeBlock code={file.text} label={file.path} /> : null}
    </li>
  );
};

/** SKILL.md open (it's what the agent reads first), every other file listed with its own Show. */
const Files = ({ files }: { readonly files: readonly SkillFile[] }): ReactElement => {
  const manifest = files.find((file) => file.path === "SKILL.md");
  const others = files.filter((file) => file !== manifest).sort((a, b) => a.path.localeCompare(b.path));
  return (
    <div className="stack">
      {manifest?.text ? <CodeBlock code={manifest.text} label="SKILL.md" /> : null}
      {others.length > 0 ? (
        <ul className="skill-files">
          {others.map((file) => (
            <FileRow key={file.path} file={file} />
          ))}
        </ul>
      ) : null}
    </div>
  );
};

const ErrorLine = ({ error }: { readonly error: Error | null }): ReactElement | null =>
  error ? <p className="field-error">{errorText(error)}</p> : null;

/** Everything in the skill at one exact commit; installing pins that commit. */
export const ReviewSkillDialog = ({
  id,
  onClose,
}: {
  readonly id: string | null;
  readonly onClose: () => void;
}): ReactElement => {
  const review = useSkillReview(id);
  const install = useInstallSkill();
  const [agents, setAgents] = useState<SkillAgents>("all");
  const data = review.data;
  return (
    <Dialog
      open={id !== null}
      onClose={onClose}
      width="lg"
      title={data ? `Review ${data.candidate.name}` : "Review skill"}
      description={data ? `${data.candidate.source} · commit ${short(data.commitSha)}` : undefined}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="check"
            disabled={!data || data.candidate.installed}
            busy={install.isPending}
            onClick={() => {
              if (!data) return;
              install.mutate(
                { id: data.candidate.id, commitSha: data.commitSha, agents },
                { onSuccess: onClose },
              );
            }}
          >
            {data?.candidate.installed ? "Installed" : "Install"}
          </Button>
        </>
      }
    >
      {review.isPending ? <DialogLoading /> : null}
      {review.error ? <DialogError message={errorText(review.error)} /> : null}
      {data ? (
        <div className="stack">
          {data.hasScripts ? (
            <p className="skill-warning">
              <Icon name="shield-alert" size={16} />
              Has scripts: agents may run them, each through your approvals.
            </p>
          ) : null}
          {/* Who gets it comes first: a skill can bundle ~100 files below. */}
          <AgentPicker value={agents} onChange={setAgents} />
          <ErrorLine error={install.error} />
          <Files files={data.files} />
        </div>
      ) : null}
    </Dialog>
  );
};

export const AssignSkillDialog = ({
  skill,
  onClose,
}: {
  readonly skill: InstalledSkill | null;
  readonly onClose: () => void;
}): ReactElement => {
  const change = useChangeSkill();
  const [agents, setAgents] = useState<SkillAgents | null>(null);
  const value = agents ?? skill?.agents ?? "all";
  const close = (): void => {
    setAgents(null);
    onClose();
  };
  return (
    <Dialog
      open={skill !== null}
      onClose={close}
      title={`Agents for ${skill?.name ?? ""}`}
      width="sm"
      footer={
        <>
          <Button variant="quiet" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={change.isPending}
            onClick={() => {
              if (skill) change.mutate({ name: skill.name, change: { agents: value } }, { onSuccess: close });
            }}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="stack">
        <AgentPicker value={value} onChange={setAgents} />
        <ErrorLine error={change.error} />
      </div>
    </Dialog>
  );
};

/** The diff from the pinned commit to the new one; runs keep the pinned version until you approve. */
export const UpdateSkillDialog = ({
  name,
  onClose,
}: {
  readonly name: string | null;
  readonly onClose: () => void;
}): ReactElement => {
  const update = useSkillUpdate(name);
  const approve = useApproveSkillUpdate();
  const data = update.data;
  return (
    <Dialog
      open={name !== null}
      onClose={onClose}
      width="lg"
      title={`Update ${name ?? ""}`}
      description={data ? `${short(data.fromSha)} → ${short(data.toSha)}` : undefined}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Keep current
          </Button>
          <Button
            variant="primary"
            disabled={!data}
            busy={approve.isPending}
            onClick={() => {
              if (data) approve.mutate({ name: data.name, toSha: data.toSha }, { onSuccess: onClose });
            }}
          >
            Approve update
          </Button>
        </>
      }
    >
      {update.isPending ? <DialogLoading /> : null}
      {update.error ? <DialogError message={errorText(update.error)} /> : null}
      {data ? (
        data.diff ? (
          <CodeBlock code={data.diff} diff label="Changes" />
        ) : (
          <p className="muted">No text changes in this skill's folder.</p>
        )
      ) : null}
      <ErrorLine error={approve.error} />
    </Dialog>
  );
};
