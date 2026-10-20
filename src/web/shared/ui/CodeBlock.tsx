import type { ReactElement } from "react";
import { cx } from "../lib/cx.js";
import { Button } from "./Button.js";
import { useCopy } from "./CopyChip.js";
import { InlineNote } from "./InlineNote.js";

const DIFF_CLASS: Readonly<Record<string, string>> = { "+": "diff-add", "-": "diff-del", "@": "diff-hunk" };

const lineClass = (line: string): string | undefined =>
  line.startsWith("+++") || line.startsWith("---") ? "diff-file" : DIFF_CLASS[line.charAt(0)];

export interface CodeBlockProps {
  readonly code: string;
  readonly diff?: boolean;
  readonly label?: string;
  /** A copy button in the top-right corner. */
  readonly copy?: boolean;
}

const CopyCode = ({ code }: { readonly code: string }): ReactElement => {
  const [note, copy] = useCopy(code);
  return (
    <span className="code-copy">
      <InlineNote note={note} />
      <Button size="sm" variant="ghost" icon="copy" aria-label="Copy" title="Copy" onClick={copy} />
    </span>
  );
};

// ponytail: diff colouring by line prefix; Shiki highlighting is deferred until code views need it.
export const CodeBlock = ({ code, diff = false, label, copy = false }: CodeBlockProps): ReactElement => {
  const block = (
    // Scrollable region must be reachable by keyboard.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <pre className="code" tabIndex={0} {...(label ? { "aria-label": label } : {})}>
      <code>
        {diff
          ? code.split("\n").map((line, index) => (
              // Lines of a static diff never reorder: the index is the line's identity.
              <span key={index} className={cx("code-line", lineClass(line))}>
                {line}
                {"\n"}
              </span>
            ))
          : code}
      </code>
    </pre>
  );
  return copy ? (
    <div className="code-wrap">
      {block}
      <CopyCode code={code} />
    </div>
  ) : (
    block
  );
};
