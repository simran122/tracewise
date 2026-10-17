import { type DragEvent, type ReactElement, useRef, useState } from "react";
import { MAX_UPLOADED_SKILL_BYTES, type SkillAgents } from "../../../shared/schemas/skills.js";
import { errorText, fieldErrors } from "../../shared/api/http.js";
import { useUploadSkill } from "../../shared/api/skills.js";
import { cx } from "../../shared/lib/cx.js";
import { Button } from "../../shared/ui/Button.js";
import { CodeBlock } from "../../shared/ui/CodeBlock.js";
import { Dialog } from "../../shared/ui/Dialog.js";
import { Icon } from "../../shared/ui/Icon.js";
import { AgentPicker } from "./AgentPicker.js";

interface Picked {
  readonly name: string;
  readonly content: string;
}

/** Your own SKILL.md from a file: choose or drop it, read it, pick agents, install. */
export const AddSkillFileDialog = ({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactElement => {
  const upload = useUploadSkill();
  const input = useRef<HTMLInputElement | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [agents, setAgents] = useState<SkillAgents>("all");

  const close = (): void => {
    setPicked(null);
    setProblem(null);
    setAgents("all");
    upload.reset();
    onClose();
  };

  const read = (file: File | undefined): void => {
    upload.reset();
    if (!file) return;
    if (file.size > MAX_UPLOADED_SKILL_BYTES) {
      setPicked(null);
      setProblem("SKILL.md must be 256 KB or smaller.");
      return;
    }
    file.text().then(
      (content) => {
        setPicked({ name: file.name, content });
        setProblem(null);
      },
      () => {
        setProblem("This file couldn't be read.");
      },
    );
  };

  const choose = (): void => {
    input.current?.click();
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    read(event.dataTransfer.files[0]);
  };

  const fileError = problem ?? fieldErrors(upload.error)["content"] ?? null;
  const otherError = upload.error && !fieldErrors(upload.error)["content"] ? errorText(upload.error) : null;

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add a skill from SKILL.md"
      description="Its front matter gives the skill's name and description."
      footer={
        <>
          <Button variant="quiet" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="check"
            disabled={!picked}
            busy={upload.isPending}
            onClick={() => {
              if (picked) upload.mutate({ content: picked.content, agents }, { onSuccess: close });
            }}
          >
            Install
          </Button>
        </>
      }
    >
      <div className="upload-body">
        <AgentPicker value={agents} onChange={setAgents} />
        <input
          ref={input}
          type="file"
          accept=".md,text/markdown,text/plain"
          className="visually-hidden"
          tabIndex={-1}
          aria-label="SKILL.md file"
          onChange={(event) => {
            read(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        {picked ? (
          <>
            <div className="upload-file">
              <Icon name="file-text" size={18} />
              <span className="grow ellipsis">
                <b>{picked.name}</b>{" "}
                <span className="muted">{(new Blob([picked.content]).size / 1024).toFixed(1)} KB</span>
              </span>
              <Button size="sm" variant="quiet" icon="folder" onClick={choose}>
                Change file
              </Button>
              <Button
                size="sm"
                variant="quiet"
                icon="x"
                onClick={() => {
                  setPicked(null);
                  setProblem(null);
                  upload.reset();
                }}
              >
                Remove file
              </Button>
            </div>
            {fileError ? <p className="field-error">{fileError}</p> : null}
            {otherError ? <p className="field-error">{otherError}</p> : null}
            <div className="upload-preview">
              <CodeBlock code={picked.content} label={picked.name} />
            </div>
          </>
        ) : (
          <>
            {/* The drop area is a convenience; "Choose file" is the keyboard way in. */}
            <div
              className={cx(
                "upload-drop",
                dragging && "upload-drop-active",
                fileError && "upload-drop-invalid",
              )}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => {
                setDragging(false);
              }}
              onDrop={onDrop}
            >
              <span className="upload-drop-icon">
                <Icon name="cloud-upload" size={28} />
              </span>
              <b>{dragging ? "Release to add it" : "Drop your SKILL.md here"}</b>
              <span className="muted">or choose it from your Mac · Markdown, up to 256 KB</span>
              <Button variant="primary" icon="folder" onClick={choose}>
                Choose file
              </Button>
            </div>
            {fileError ? <p className="field-error">{fileError}</p> : null}
            {otherError ? <p className="field-error">{otherError}</p> : null}
          </>
        )}
      </div>
    </Dialog>
  );
};
