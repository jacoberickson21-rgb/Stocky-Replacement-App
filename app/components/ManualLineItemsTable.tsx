import { Component, type ErrorInfo, type ReactNode } from "react";
import { SkuEditor } from "./SkuEditor";
import { SimpleBarcodeInput } from "./SimpleBarcodeInput";
import { lineTotal, formatCurrency } from "../utils/money";

// One line of the manual invoice builder (also what the draft autosave stores).
export type ManualLineItem = {
  key: string;
  sku: string;
  description: string;
  quantity: number;
  unitCost: number;
  retailPrice: number | null;
  shopifyPrice: number | null;
  shopifyCost: number | null;
  updateShopifyCost: boolean;
  variantId: string | null;
  inventoryItemId: string | null;
  productGroupKey: string | null;
  variantOptions: { name: string; value: string }[] | null;
  productTitle: string | null;
  variantTitle: string | null;
  barcode: string;
  vendorId: string;
  // Shopify's SKU when the line was added (linked lines). Optional so old drafts load.
  shopifySku?: string;
  // "Also update SKU in Shopify" — pushed after receive. Optional so old drafts load.
  pushSkuToShopify?: boolean;
};

// The fields of a product-search result that become a line item. Everything except
// variantId may be missing or null in real data (null SKU/barcode/cost/price...).
export type SearchResultForLine = {
  variantId: string;
  productTitle?: string | null;
  variantTitle?: string | null;
  sku?: string | null;
  inventoryItemId?: string | null;
  unitCost?: number | null;
  price?: number | null;
  barcode?: string | null;
};

function finiteOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

// Search result → line item. Same values the builder always used; every nullable
// field gets a safe default so nothing downstream sees null/undefined/NaN.
export function lineItemFromSearchResult(result: SearchResultForLine, key: string, vendorId: string): ManualLineItem {
  const sku = result.sku ?? "";
  const unitCost = finiteOrNull(result.unitCost);
  const price = finiteOrNull(result.price);
  return {
    key,
    sku,
    description: result.productTitle || "(untitled product)",
    quantity: 1,
    unitCost: unitCost ?? 0,
    retailPrice: price,
    shopifyPrice: price,
    shopifyCost: unitCost,
    updateShopifyCost: false,
    variantId: result.variantId,
    inventoryItemId: result.inventoryItemId ?? null,
    productGroupKey: null,
    variantOptions: null,
    productTitle: null,
    variantTitle: result.variantTitle && result.variantTitle !== "Default Title" ? result.variantTitle : null,
    barcode: result.barcode ?? "",
    vendorId,
    shopifySku: sku,
    pushSkuToShopify: false,
  };
}

// A line read back from a saved draft (localStorage, possibly written by an older
// version of the page). Coerces every field to its expected type. Keys are reassigned
// by the caller so restored lines can't collide with newly added ones.
export function normalizeDraftLineItem(raw: unknown, key: string): ManualLineItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const qty = finiteOrNull(r.quantity);
  const variantOptions = Array.isArray(r.variantOptions)
    ? r.variantOptions
        .filter((o): o is { name: unknown; value: unknown } => !!o && typeof o === "object")
        .map((o) => ({ name: str(o.name), value: str(o.value) }))
    : null;
  return {
    key,
    sku: str(r.sku),
    description: str(r.description) || "(no description)",
    quantity: qty ?? 1,
    unitCost: finiteOrNull(r.unitCost) ?? 0,
    retailPrice: finiteOrNull(r.retailPrice),
    shopifyPrice: finiteOrNull(r.shopifyPrice),
    shopifyCost: finiteOrNull(r.shopifyCost),
    updateShopifyCost: r.updateShopifyCost === true,
    variantId: strOrNull(r.variantId),
    inventoryItemId: strOrNull(r.inventoryItemId),
    productGroupKey: strOrNull(r.productGroupKey),
    variantOptions,
    productTitle: strOrNull(r.productTitle),
    variantTitle: strOrNull(r.variantTitle),
    barcode: str(r.barcode),
    vendorId: str(r.vendorId),
    shopifySku: typeof r.shopifySku === "string" ? r.shopifySku : undefined,
    pushSkuToShopify: r.pushSkuToShopify === true,
  };
}

// Catches a render error in one part of the page (one line, the search results) so it
// can't take the whole page down. Logs what was being rendered to the console.
export class SafeBoundary extends Component<
  { label: string; context?: unknown; fallback: (error: Error) => ReactNode; resetKey?: unknown; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[${this.props.label}] render failed`, { context: this.props.context, error, componentStack: info.componentStack });
  }
  componentDidUpdate(prev: { resetKey?: unknown }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }
  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

export type VendorOption = { id: string; name: string };

type RowProps = {
  item: ManualLineItem;
  isLast: boolean;
  multiVendorMode: boolean;
  vendorOptions: VendorOption[];
  vendorNames: Record<string, string>;
  duplicateSku: boolean;
  onUpdate: (key: string, patch: Partial<ManualLineItem>) => void;
  onRemove: (key: string) => void;
};

const cellPad = "px-2 py-2 align-top";
const numInput =
  "w-full min-w-0 text-right border border-gray-300 dark:border-gray-600 rounded-md px-1.5 py-1 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100";

function ManualLineItemRow({ item, isLast, multiVendorMode, vendorOptions, vendorNames, duplicateSku, onUpdate, onRemove }: RowProps) {
  const fullName = item.variantTitle ? `${item.description} — ${item.variantTitle}` : item.description;
  const rp = item.retailPrice;
  const uc = item.unitCost;
  let margin: ReactNode = <span className="text-gray-400 dark:text-gray-500">—</span>;
  if (rp && uc && Number.isFinite(rp) && Number.isFinite(uc)) {
    const pct = ((rp - uc) / rp) * 100;
    const cls = pct >= 40
      ? "text-green-600 dark:text-green-400 font-medium"
      : pct >= 20
      ? "text-amber-600 dark:text-amber-400 font-medium"
      : "text-red-600 dark:text-red-400 font-medium";
    // Drop the decimal for extreme values (e.g. -1135%) so it fits the narrow column
    margin = <span className={`tabular-nums ${cls}`} title={`${pct.toFixed(1)}%`}>{Math.abs(pct) >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%</span>;
  }
  // The row's vendor stays selectable even if it was unticked in the header.
  const rowVendorOptions =
    item.vendorId && !vendorOptions.some((v) => v.id === item.vendorId)
      ? [...vendorOptions, { id: item.vendorId, name: vendorNames[item.vendorId] ?? `Vendor ${item.vendorId}` }]
      : vendorOptions;

  return (
    <tr className={isLast ? "" : "border-b border-gray-100 dark:border-gray-700"} data-line-key={item.key}>
      <td className={`${cellPad} min-w-0`}>
        <div className="font-medium text-gray-800 dark:text-gray-100 truncate" title={fullName}>{item.description}</div>
        {item.variantTitle && (
          <div className="text-xs text-gray-500 dark:text-gray-400 truncate" title={item.variantTitle}>{item.variantTitle}</div>
        )}
        <SkuEditor
          sku={item.sku}
          onChange={(v) => onUpdate(item.key, { sku: v })}
          variantId={item.variantId}
          originalSku={item.variantId ? (item.shopifySku ?? item.sku) : ""}
          pushToShopify={!!item.pushSkuToShopify}
          onPushChange={(checked) => onUpdate(item.key, { pushSkuToShopify: checked })}
          duplicateOnInvoice={duplicateSku}
        />
        {item.variantId === null && (
          <span className="mt-0.5 inline-block text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-700 rounded px-1 py-0.5">
            Manual
          </span>
        )}
      </td>
      {multiVendorMode && (
        <td className={cellPad}>
          <select
            value={item.vendorId}
            onChange={(e) => onUpdate(item.key, { vendorId: e.target.value })}
            className="w-full min-w-0 border border-gray-200 dark:border-gray-600 rounded px-1 py-1 text-xs bg-white dark:bg-gray-800 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          >
            {rowVendorOptions.map((v) => (
              <option key={v.id} value={v.id}>{v.name}</option>
            ))}
          </select>
        </td>
      )}
      <td className={cellPad}>
        <input
          type="number"
          min="1"
          value={item.quantity}
          onChange={(e) => onUpdate(item.key, { quantity: Number(e.target.value) })}
          aria-label="Quantity"
          className={numInput}
        />
      </td>
      <td className={cellPad}>
        <input
          type="number"
          min="0"
          step="0.01"
          value={item.unitCost}
          onChange={(e) => onUpdate(item.key, { unitCost: Number(e.target.value) })}
          aria-label="Unit cost"
          className={numInput}
        />
        {item.inventoryItemId !== null && item.unitCost !== (item.shopifyCost ?? 0) && (
          <label className="mt-1 flex items-start justify-end gap-1 cursor-pointer text-right">
            <input
              type="checkbox"
              checked={item.updateShopifyCost}
              onChange={() => onUpdate(item.key, { updateShopifyCost: !item.updateShopifyCost })}
              className="mt-0.5 h-3 w-3 shrink-0 rounded border-gray-300 dark:border-gray-600 text-indigo-600 focus:ring-indigo-500"
            />
            <span className="text-[11px] leading-tight text-gray-500 dark:text-gray-400">Update Shopify cost</span>
          </label>
        )}
      </td>
      <td className={`${cellPad} pt-3 text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300`} data-col="line-total">
        {formatCurrency(lineTotal(item.quantity, item.unitCost))}
      </td>
      <td className={cellPad}>
        <input
          type="number"
          min="0"
          step="0.01"
          value={item.retailPrice ?? ""}
          onChange={(e) => onUpdate(item.key, { retailPrice: e.target.value ? Number(e.target.value) : null })}
          placeholder="—"
          aria-label="Retail price"
          className={numInput}
        />
      </td>
      <td className="px-1 py-2 pt-3 align-top text-right text-sm whitespace-nowrap">{margin}</td>
      <td className={cellPad}>
        <SimpleBarcodeInput
          value={item.barcode}
          onChange={(v) => onUpdate(item.key, { barcode: v })}
          placeholder="Scan or type…"
          inputClassName="w-full min-w-0 border border-gray-300 dark:border-gray-600 rounded-md px-1.5 py-1 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
        />
      </td>
      <td className={`${cellPad} pt-2.5 text-center`}>
        <button
          type="button"
          onClick={() => onRemove(item.key)}
          aria-label="Remove item"
          className="text-gray-400 hover:text-red-500 transition-colors text-lg leading-none"
        >
          ×
        </button>
      </td>
    </tr>
  );
}

type TableProps = {
  items: ManualLineItem[];
  multiVendorMode: boolean;
  vendorOptions: VendorOption[];
  // Names for every vendor id (so a line whose vendor was unticked still shows its name)
  vendorNames?: Record<string, string>;
  dupSkuLineKeys: Set<string>;
  onUpdate: (key: string, patch: Partial<ManualLineItem>) => void;
  onRemove: (key: string) => void;
  searchRow: ReactNode;
};

// Manual invoice builder line items. Each line has its own error boundary; this outer
// one covers the rest of the table (header, totals) and keeps the search usable.
export function ManualLineItemsTable(props: TableProps) {
  return (
    <SafeBoundary
      label="ManualLineItemsTable"
      context={props.items}
      resetKey={props.items}
      fallback={(error) => (
        <div className="border border-red-200 dark:border-red-800 rounded-xl p-3 space-y-2">
          <p className="text-xs text-red-700 dark:text-red-300">
            The line items couldn't be displayed ({error.message}). Details are in the browser console. Your lines are still in the form; removing the last added line or reloading the draft may help.
          </p>
          {props.searchRow}
        </div>
      )}
    >
      <ManualLineItemsTableInner {...props} />
    </SafeBoundary>
  );
}

// Fixed column widths so every column fits at laptop widths; the search row (passed in)
// sits directly under the last line, and the totals row under that. Horizontal scroll
// only kicks in below the lg breakpoint.
function ManualLineItemsTableInner({
  items,
  multiVendorMode,
  vendorOptions,
  vendorNames = {},
  dupSkuLineKeys,
  onUpdate,
  onRemove,
  searchRow,
}: TableProps) {
  const colCount = multiVendorMode ? 9 : 8;
  const th = "px-2 py-2 text-xs font-medium text-gray-600 dark:text-gray-400 whitespace-nowrap";
  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl">
      <div className="overflow-x-auto lg:overflow-visible rounded-xl">
        <table className="w-full table-fixed text-sm min-w-[780px] lg:min-w-0" data-testid="manual-line-items">
          <colgroup>
            <col />
            {/* Slightly narrower below xl (1280px) so Product keeps room on smaller laptops */}
            {multiVendorMode && <col className="w-[100px] xl:w-[120px]" />}
            <col className="w-[60px] xl:w-[68px]" />
            <col className="w-[88px] xl:w-[96px]" />
            <col className="w-[88px] xl:w-[92px]" />
            <col className="w-[84px] xl:w-[90px]" />
            <col className="w-[60px] xl:w-[64px]" />
            <col className="w-[124px] xl:w-[160px]" />
            <col className="w-[32px] xl:w-[36px]" />
          </colgroup>
          <thead>
            <tr className="bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
              <th className={`${th} text-left rounded-tl-xl`}>Product / SKU</th>
              {multiVendorMode && <th className={`${th} text-left`}>Vendor</th>}
              <th className={`${th} text-right`}>Qty</th>
              <th className={`${th} text-right`}>Unit Cost</th>
              <th className={`${th} text-right`}>Line Total</th>
              <th className={`${th} text-right`}>Retail Price</th>
              <th className={`${th} text-right`}>Margin</th>
              <th className={`${th} text-left`}>Barcode</th>
              <th className={`${th} rounded-tr-xl`} aria-label="Remove" />
            </tr>
          </thead>
          <tbody>
            {items.map((item, idx) => (
              <SafeBoundary
                key={item.key}
                label="ManualLineItems"
                context={item}
                resetKey={item}
                fallback={(error) => {
                  // Only plain strings here: the fallback must not trip over the same bad value
                  const safe = (v: unknown) => { try { return typeof v === "string" ? v : JSON.stringify(v) ?? ""; } catch { return ""; } };
                  const label = [safe(item.description) || "no description", item.sku ? `SKU ${safe(item.sku)}` : "", safe(item.variantId)].filter(Boolean).join(", ");
                  return (
                    <tr className="border-b border-gray-100 dark:border-gray-700 bg-red-50 dark:bg-red-950/30">
                      <td colSpan={colCount} className="px-3 py-2 text-xs text-red-700 dark:text-red-300">
                        This line couldn't be displayed ({label}): {safe(error?.message)}. Details are in the browser console.{" "}
                        <button type="button" onClick={() => onRemove(item.key)} className="font-semibold underline">Remove line</button>
                      </td>
                    </tr>
                  );
                }}
              >
                <ManualLineItemRow
                  item={item}
                  isLast={idx === items.length - 1}
                  multiVendorMode={multiVendorMode}
                  vendorOptions={vendorOptions}
                  vendorNames={vendorNames}
                  duplicateSku={dupSkuLineKeys.has(item.key)}
                  onUpdate={onUpdate}
                  onRemove={onRemove}
                />
              </SafeBoundary>
            ))}
          </tbody>
          <tbody>
            <tr className={items.length > 0 ? "border-t border-gray-200 dark:border-gray-700" : ""}>
              <td colSpan={colCount} className="px-2 py-2 bg-indigo-50/40 dark:bg-indigo-950/10" data-testid="manual-search-row">
                {searchRow}
              </td>
            </tr>
          </tbody>
          {items.length > 0 && (
            <tfoot>
              <tr className="bg-gray-50 dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700 font-semibold">
                <td className="px-2 py-2 text-gray-500 dark:text-gray-400 rounded-bl-xl" colSpan={multiVendorMode ? 2 : 1}>Totals</td>
                <td className="px-2 py-2 text-right tabular-nums text-gray-800 dark:text-gray-100">
                  {items.reduce((s, i) => s + (Number.isFinite(Number(i.quantity)) ? Number(i.quantity) : 0), 0)}
                </td>
                <td />
                <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap text-gray-800 dark:text-gray-100" data-testid="manual-subtotal">
                  {formatCurrency(items.reduce((s, i) => s + lineTotal(i.quantity, i.unitCost), 0))}
                </td>
                <td colSpan={4} className="rounded-br-xl" />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
