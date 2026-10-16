import type { ReactElement } from "react";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";

/** Agent and RCA text is untrusted: rendered through a sanitiser, never as raw HTML. */
export const Markdown = ({ children }: { readonly children: string }): ReactElement => (
  <div className="markdown">
    <ReactMarkdown rehypePlugins={[rehypeSanitize]}>{children}</ReactMarkdown>
  </div>
);
