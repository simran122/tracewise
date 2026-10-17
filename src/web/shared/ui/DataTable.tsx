import type { ReactElement, ReactNode } from "react";
import { cx } from "../lib/cx.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";
import { Select, type SelectOption } from "./Select.js";

export type SortDir = "asc" | "desc";

export interface Column<T, K extends string> {
  readonly key: string;
  readonly header: string;
  /** The sort this column applies when its header is clicked; omitted: not sortable. */
  readonly sort?: K;
  readonly render: (row: T) => ReactNode;
  /** Width as a CSS length (the table uses fixed layout, so long cells ellipsize instead of stretching). */
  readonly width?: string;
}

export interface DataTableProps<T, K extends string> {
  /** Read by screen readers (visually hidden). */
  readonly caption: string;
  readonly columns: readonly Column<T, K>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T) => string;
  /** The active sort; `key` null when the order comes from elsewhere (e.g. best match). */
  readonly sort: { readonly key: K | null; readonly dir: SortDir };
  readonly onSort: (key: K) => void;
  /** New data is loading: rows stay, dimmed. */
  readonly busy?: boolean;
  /** Take the remaining height of a flex column; rows scroll inside under a fixed header row. */
  readonly fill?: boolean;
}

const ARIA_SORT: Readonly<Record<SortDir, "ascending" | "descending">> = {
  asc: "ascending",
  desc: "descending",
};
const SORT_ICON: Readonly<Record<SortDir, "chevron-up" | "chevron-down">> = {
  asc: "chevron-up",
  desc: "chevron-down",
};

/** A plain table with sortable column headers (buttons in `<th aria-sort>`). Presentation only. */
export const DataTable = <T, K extends string>({
  caption,
  columns,
  rows,
  rowKey,
  sort,
  onSort,
  busy = false,
  fill = false,
}: DataTableProps<T, K>): ReactElement => (
  <div className={cx("table-scroll", fill && "table-fill")}>
    <table className={cx("data-table", busy && "data-table-busy")} aria-busy={busy}>
      <caption className="visually-hidden">{caption}</caption>
      <colgroup>
        {columns.map((column) => (
          <col key={column.key} style={column.width ? { width: column.width } : undefined} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {columns.map((column) => {
            const active = column.sort !== undefined && column.sort === sort.key;
            return (
              <th key={column.key} scope="col" aria-sort={active ? ARIA_SORT[sort.dir] : undefined}>
                {column.sort === undefined ? (
                  column.header
                ) : (
                  <button
                    type="button"
                    className={cx("sort-button", active && "sort-button-active")}
                    onClick={() => {
                      if (column.sort !== undefined) onSort(column.sort);
                    }}
                  >
                    {column.header}
                    <Icon name={active ? SORT_ICON[sort.dir] : "chevrons-up-down"} size={13} />
                  </button>
                )}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={rowKey(row)}>
            {columns.map((column) => (
              <td key={column.key}>{column.render(row)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

/** Placeholder rows: fixed ids (they never reorder) and varied bar widths so it reads like content. */
const SKELETON_ROWS = Array.from({ length: 14 }, (_, i) => `skeleton-${String(i)}`);
const BAR_WIDTHS = [72, 48, 60, 36, 84, 54] as const;

/**
 * While a table's first page loads: the table's own header with shimmering rows, filling the same space as the
 * table will, so nothing jumps when the data arrives.
 */
export const TableSkeleton = <T, K extends string>({
  caption,
  columns,
}: {
  readonly caption: string;
  readonly columns: readonly Column<T, K>[];
}): ReactElement => (
  <div className="table-scroll table-fill table-skeleton" role="status" aria-label={`Loading ${caption}`}>
    <table className="data-table" aria-hidden="true">
      <colgroup>
        {columns.map((column) => (
          <col key={column.key} style={column.width ? { width: column.width } : undefined} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column.key} scope="col">
              {column.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {SKELETON_ROWS.map((row, r) => (
          <tr key={row}>
            {columns.map((column, c) => (
              <td key={column.key}>
                <span
                  className="skeleton skeleton-line"
                  style={{ width: `${String(BAR_WIDTHS[(r + c) % BAR_WIDTHS.length] ?? 60)}%` }}
                />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

export interface PaginationProps {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly pageSizes: readonly number[];
  readonly onPage: (page: number) => void;
  readonly onPageSize: (size: number) => void;
}

/** "21–40 of 57", previous / next, and rows per page. */
export const Pagination = ({
  page,
  pageSize,
  total,
  pageSizes,
  onPage,
  onPageSize,
}: PaginationProps): ReactElement => {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const first = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const last = Math.min(total, page * pageSize);
  const sizes: SelectOption<string>[] = pageSizes.map((size) => ({
    value: String(size),
    label: `${size} per page`,
  }));
  return (
    <nav className="pagination" aria-label="Pages">
      <span className="muted" aria-live="polite">
        {first}–{last} of {total}
      </span>
      <span className="grow" />
      <div className="pagination-size">
        <Select
          label="Rows per page"
          options={sizes}
          value={String(pageSize)}
          onChange={(value) => {
            onPageSize(Number(value));
          }}
        />
      </div>
      <Button
        variant="quiet"
        size="sm"
        icon="chevron-left"
        aria-label="Previous page"
        disabled={page <= 1}
        onClick={() => {
          onPage(page - 1);
        }}
      />
      <span className="pagination-page">
        Page {Math.min(page, pages)} of {pages}
      </span>
      <Button
        variant="quiet"
        size="sm"
        icon="chevron-right"
        aria-label="Next page"
        disabled={page >= pages}
        onClick={() => {
          onPage(page + 1);
        }}
      />
    </nav>
  );
};
