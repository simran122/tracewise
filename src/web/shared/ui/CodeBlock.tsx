import type { ReactElement } from "react";
import { cx } from "../lib/cx.js";

const DIFF_CLASS: Readonly<Record<string, string>> = { "+": "diff-add", "-": "diff-del", "@": "diff-hunk" };

const lineClass = (line: string): string | undefined =>
  line.startsWith("+++") || line.startsWith("---") ? "diff-file" : DIFF_CLASS[line.charAt(0)];

export interface CodeBlockProps {
  readonly code: string;
  readonly diff?: boolean;
  readonly label?: string;
}

// ponytail: diff colouring by line prefix; Shiki highlighting is deferred until code views need it.
export const CodeBlock = ({ code, diff = false, label }: CodeBlockProps): ReactElement => (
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
