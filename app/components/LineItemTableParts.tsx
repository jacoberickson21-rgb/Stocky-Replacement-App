import type { ReactNode } from "react";

// Shared layout for line-item tables (manual invoice builder, Edit Invoice editable and
// locked tables). Fixed column widths so everything fits at laptop widths with no
// horizontal scroll; Product/SKU takes the remaining width. Below lg (1024px) the table
// gets a min width and scrolls sideways as a fallback.

// Column widths, slightly narrower below xl (1280px) so Product keeps room.
export const LINE_COL_WIDTH = {
  vendor: "w-[100px] xl:w-[120px]",
  qty: "w-[60px] xl:w-[68px]",
  unitCost: "w-[88px] xl:w-[96px]",
  lineTotal: "w-[88px] xl:w-[92px]",
  retail: "w-[84px] xl:w-[90px]",
  margin: "w-[60px] xl:w-[64px]",
  barcode: "w-[124px] xl:w-[160px]",
  remove: "w-[32px] xl:w-[36px]",
} as const;

export type LineCol = {
  key: string;
  label: string;
  align?: "left" | "right" | "center";
  width?: string; // <col> width classes; omit for the flexible Product column
};

// Cell padding / input styles
export const lineCell = "px-2 py-2 align-top";
// Read-only values in a row that also has inputs: nudge down to line up with the input text
export const lineValueCell = "px-2 py-2 pt-3 align-top";
export const lineNumInput =
  "w-full min-w-0 text-right border border-gray-300 dark:border-gray-600 rounded-md px-1.5 py-1 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100";
export const lineTextInput =
  "w-full min-w-0 border border-gray-300 dark:border-gray-600 rounded-md px-1.5 py-1 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100";
// Small "also update in Shopify"-style checkbox under an input; wraps instead of widening the cell
export const lineCheckLabel = "mt-1 flex items-start justify-end gap-1 cursor-pointer text-right";
export const lineCheckBox = "mt-0.5 h-3 w-3 shrink-0 rounded border-gray-300 dark:border-gray-600 text-indigo-600 focus:ring-indigo-500";
export const lineCheckText = "text-[11px] leading-tight text-gray-500 dark:text-gray-400";
export const lineFooterCell = "px-2 py-2";
// Put these on the first / last footer cell so its background follows the rounded corners
export const lineFooterFirst = "rounded-bl-xl";
export const lineFooterLast = "rounded-br-xl";

// Product name (truncated, full text in the tooltip) and optional variant title
export function LineProductName({ name, variantTitle }: { name: string; variantTitle?: string | null }) {
  const full = variantTitle ? `${name} — ${variantTitle}` : name;
  return (
    <>
      <div className="font-medium text-gray-800 dark:text-gray-100 truncate" title={full}>{name}</div>
      {variantTitle && (
        <div className="text-xs text-gray-500 dark:text-gray-400 truncate" title={variantTitle}>{variantTitle}</div>
      )}
    </>
  );
}

// Margin % (retail vs cost), coloured; "—" when either is missing/zero
export function LineMargin({ retail, cost }: { retail: number | null | undefined; cost: number | null | undefined }) {
  const rp = retail;
  const uc = cost;
  if (!rp || !uc || !Number.isFinite(rp) || !Number.isFinite(uc)) {
    return <span className="text-gray-400 dark:text-gray-500">—</span>;
  }
  const pct = ((rp - uc) / rp) * 100;
  const cls = pct >= 40
    ? "text-green-600 dark:text-green-400 font-medium"
    : pct >= 20
    ? "text-amber-600 dark:text-amber-400 font-medium"
    : "text-red-600 dark:text-red-400 font-medium";
  // Drop the decimal for extreme values (e.g. -1135%) so it fits the narrow column
  return <span className={`tabular-nums ${cls}`} title={`${pct.toFixed(1)}%`}>{Math.abs(pct) >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%</span>;
}
export const lineMarginCell = "px-1 py-2 pt-3 align-top text-right text-sm whitespace-nowrap";

// The table frame: bordered box, header, line rows, optional search row directly under
// the last line, optional totals row at the bottom.
export function LineItemTableFrame({
  columns,
  rows,
  hasRows,
  searchRow,
  footer,
  testId,
  minWidthClass = "min-w-[780px]",
}: {
  columns: LineCol[];
  rows: ReactNode;
  hasRows: boolean;
  searchRow?: ReactNode;
  footer?: ReactNode; // the <td>s of the totals row
  testId?: string;
  minWidthClass?: string; // min width below lg, where the table scrolls sideways instead
}) {
  const th = "px-2 py-2 text-xs font-medium text-gray-600 dark:text-gray-400 whitespace-nowrap";
  const align = (a: LineCol["align"]) => (a === "right" ? "text-right" : a === "center" ? "text-center" : "text-left");
  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl">
      <div className="overflow-x-auto lg:overflow-visible rounded-xl">
        <table className={`w-full table-fixed text-sm ${minWidthClass} lg:min-w-0`} data-testid={testId}>
          <colgroup>
            {columns.map((c) => <col key={c.key} className={c.width} />)}
          </colgroup>
          <thead>
            <tr className="bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
              {columns.map((c, i) => (
                <th
                  key={c.key}
                  className={`${th} ${align(c.align)} ${i === 0 ? "rounded-tl-xl" : ""} ${i === columns.length - 1 ? "rounded-tr-xl" : ""}`}
                  aria-label={c.label ? undefined : c.key}
                >
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700">{rows}</tbody>
          {searchRow !== undefined && (
            <tbody>
              <tr className={hasRows ? "border-t border-gray-200 dark:border-gray-700" : ""}>
                <td colSpan={columns.length} className={`px-2 py-2 bg-indigo-50/40 dark:bg-indigo-950/10 ${footer && hasRows ? "" : "rounded-b-xl"}`} data-testid="line-search-row">
                  {searchRow}
                </td>
              </tr>
            </tbody>
          )}
          {footer && hasRows && (
            <tfoot>
              <tr className="bg-gray-50 dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700 font-semibold">{footer}</tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
