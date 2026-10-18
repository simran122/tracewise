import type { Element, ElementContent, Root } from "hast";

/** "1,725", "259.20", "-3%", "$1.2k", "120 ms": a value to compare down a column, so it aligns right. */
const NUMBER = /^[-+−]?[$€£₹¥]?\s?\d[\d,]*(\.\d+)?\s?(%|[kKmMbB]|x|ms|s)?$/;
/** Cells this short ("14 Oct", "16 Oct 23:28", a node name) read best on one line. */
const SHORT_CHARS = 28;
const PLACEHOLDERS: ReadonlySet<string> = new Set(["", "-", "–", "—", "n/a", "N/A"]);

type ColumnKind = "num" | "nowrap" | "wrap";

const textOf = (node: ElementContent): string =>
  node.type === "text" ? node.value : node.type === "element" ? node.children.map(textOf).join("") : "";

const childElements = (node: Element, tags: ReadonlySet<string>): Element[] =>
  node.children.filter((child): child is Element => child.type === "element" && tags.has(child.tagName));

const SECTIONS: ReadonlySet<string> = new Set(["thead", "tbody"]);
const ROWS: ReadonlySet<string> = new Set(["tr"]);
const CELLS: ReadonlySet<string> = new Set(["th", "td"]);

const kindOf = (header: string, values: readonly string[]): ColumnKind => {
  const filled = values.filter((value) => !PLACEHOLDERS.has(value));
  if (filled.length > 0 && filled.every((value) => NUMBER.test(value))) return "num";
  return [header, ...values].every((value) => value.length <= SHORT_CHARS) ? "nowrap" : "wrap";
};

/** Marks each column (numbers, short values, prose) so the stylesheet can align and wrap it. One pass per table. */
const markColumns = (table: Element): void => {
  const rows = childElements(table, SECTIONS).flatMap((section) => childElements(section, ROWS));
  const cells = rows.map((row) => childElements(row, CELLS));
  const [header = [], ...body] = cells;
  header.forEach((th, column) => {
    const kind = kindOf(
      textOf(th).trim(),
      body.map((row) => (row[column] ? textOf(row[column]).trim() : "")),
    );
    for (const row of cells) {
      const cell = row[column];
      if (cell) cell.properties = { ...cell.properties, className: [kind] };
    }
  });
};

const wrapTables = (parent: Root | Element): void => {
  parent.children = parent.children.map((child) => {
    if (child.type !== "element") return child;
    if (child.tagName !== "table") {
      wrapTables(child);
      return child;
    }
    markColumns(child);
    return { type: "element", tagName: "div", properties: { className: ["md-table"] }, children: [child] };
  });
};

/**
 * Report tables: each in a scrolling card, number columns right-aligned, short columns on one line. Runs after the
 * sanitiser, so the classes it adds are the app's own.
 */
export const rehypeTables =
  () =>
  (tree: Root): void => {
    wrapTables(tree);
  };
