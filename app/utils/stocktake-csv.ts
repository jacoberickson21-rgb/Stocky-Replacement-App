// CSV-scoped stocktakes: types and helpers shared by the server match and the
// browser preview. Keep free of server-only imports.

export const CSV_SCOPE_MAX_ROWS = 5000;

export const EXCEL_NOTE =
  "Excel may have changed this value — save the CSV from a text format or format the column as Text.";

// One CSV row that did not become part of the scope.
export type CsvIssueKind = "UNMATCHED" | "AMBIGUOUS" | "UNTRACKED";

export type CsvIssueRow = {
  rowNumber: number;
  kind: CsvIssueKind;
  reason: string;
  // The row exactly as it was in the file, keyed by original header.
  values: Record<string, string>;
};

export type CsvDuplicate = {
  variantId: string;
  label: string;
  rowNumbers: number[];
  quantities: (number | null)[];
  total: number | null;
};

export type CsvConflict = {
  rowNumber: number;
  sku: string;
  barcode: string;
  skuVariant: string;
  barcodeVariant: string;
};

export type CsvScopeVariant = {
  variantId: string;
  productId: string;
  title: string;
  variantTitle: string;
  sku: string | null;
  barcode: string | null;
  vendor: string | null;
  status: string;
  currentInventory: number;
  cost: number | null;
  // Summed CSV quantity. Reference only, never a count.
  referenceQty: number | null;
  // false = only in scope through "Include all variants of matched products"
  fromCsv: boolean;
};

export type CsvMatchCounts = {
  totalRows: number;
  matched: number;
  unmatched: number;
  duplicate: number;
  untracked: number;
  ambiguous: number;
  unreadableQty: number;
  conflicts: number;
};

export type CsvMatchResult = {
  fileName: string;
  headers: string[];
  columns: { sku: string | null; barcode: string | null; quantity: string | null; name: string | null };
  counts: CsvMatchCounts;
  issues: CsvIssueRow[];
  duplicates: CsvDuplicate[];
  conflicts: CsvConflict[];
  unreadableQtyRows: { rowNumber: number; value: string }[];
  // Matched variants (fromCsv) plus every other tracked variant of their
  // products (fromCsv false), ordered by product so families stay together.
  variants: CsvScopeVariant[];
};

export type CsvScopeSelection = {
  includeAllVariants: boolean;
  excludedVariantIds: string[];
  excludedProductIds: string[];
};

export const EMPTY_CSV_SELECTION: CsvScopeSelection = {
  includeAllVariants: false,
  excludedVariantIds: [],
  excludedProductIds: [],
};

// Variants shown in the preview: CSV matches, plus siblings when the toggle is on.
export function visibleCsvVariants(variants: CsvScopeVariant[], includeAllVariants: boolean): CsvScopeVariant[] {
  return includeAllVariants ? variants : variants.filter((v) => v.fromCsv);
}

// final = (csvMatched ∪ siblings-if-toggled) − excluded variants − excluded families
export function resolveCsvScope(variants: CsvScopeVariant[], sel: CsvScopeSelection): CsvScopeVariant[] {
  const exV = new Set(sel.excludedVariantIds);
  const exP = new Set(sel.excludedProductIds);
  return visibleCsvVariants(variants, sel.includeAllVariants).filter(
    (v) => !exV.has(v.variantId) && !exP.has(v.productId)
  );
}

// Leading apostrophe on anything a spreadsheet would treat as a formula.
export function csvSafeCell(value: string): string {
  const v = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function buildUnmatchedCsv(result: CsvMatchResult): string {
  const header = ["Row", ...result.headers, "Status", "Reason"];
  const lines = [header.map(csvSafeCell).join(",")];
  for (const r of result.issues) {
    const status = r.kind === "UNTRACKED" ? "Tracking off" : r.kind === "AMBIGUOUS" ? "Ambiguous" : "Unmatched";
    lines.push(
      [String(r.rowNumber), ...result.headers.map((h) => r.values[h] ?? ""), status, r.reason].map(csvSafeCell).join(",")
    );
  }
  return lines.join("\r\n") + "\r\n";
}
