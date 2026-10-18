import type { Heading, PhrasingContent, Root, RootContent } from "mdast";
import type { ReactElement } from "react";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { rehypeTables } from "./rehype-tables.js";

/** The text after a section title, without the line break that ended the title. */
const afterTitle = (rest: readonly PhrasingContent[]): PhrasingContent[] => {
  const [head, ...tail] = rest;
  if (head?.type === "break") return tail;
  if (head?.type !== "text") return [...rest];
  const value = head.value.replace(/^\n/, "");
  return value ? [{ ...head, value }, ...tail] : tail;
};

/** A paragraph that opens with a bold line on its own ("**Nodes**⏎text") is a section: heading, then its text. */
const asSection = (node: RootContent): RootContent[] => {
  if (node.type !== "paragraph") return [node];
  const [title, ...rest] = node.children;
  const next = rest[0];
  const ownLine = !next || next.type === "break" || (next.type === "text" && next.value.startsWith("\n"));
  if (title?.type !== "strong" || !ownLine) return [node];
  const heading: Heading = { type: "heading", depth: 3, children: title.children };
  const text = afterTitle(rest);
  return text.length > 0 ? [heading, { type: "paragraph", children: text }] : [heading];
};

/**
 * Agents title a report's sections with bold lines: they become headings, so the sections stand apart. Top level
 * only: bold words inside sentences, lists and tables stay bold.
 */
const remarkSectionTitles =
  () =>
  (tree: Root): void => {
    tree.children = tree.children.flatMap(asSection);
  };

/**
 * Agent and RCA text, GitHub-flavoured (tables, task lists, strikethrough, links). It's untrusted: rendered through a
 * sanitiser, never as raw HTML.
 */
export const Markdown = ({ children }: { readonly children: string }): ReactElement => (
  <div className="markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm, remarkSectionTitles]} rehypePlugins={[rehypeSanitize, rehypeTables]}>
      {children}
    </ReactMarkdown>
  </div>
);

/** One line of agent text inside a list item, cell or sentence (an RCA's summary, steps, fixes): no paragraph. */
export const InlineMarkdown = ({ children }: { readonly children: string }): ReactElement => (
  <span className="markdown-inline">
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeSanitize]}
      disallowedElements={["p"]}
      unwrapDisallowed
    >
      {children}
    </ReactMarkdown>
  </span>
);
