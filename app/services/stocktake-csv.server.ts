import Papa from "papaparse";
import { Prisma } from "@prisma/client";
import { getDb } from "../db.server";
import {
  CSV_SCOPE_MAX_ROWS,
  EXCEL_NOTE,
  type CsvConflict,
  type CsvDuplicate,
  type CsvIssueRow,
  type CsvMatchResult,
  type CsvScopeVariant,
} from "../utils/stocktake-csv";

// Parses an uploaded scope CSV and matches it against ProductCache. Read-only:
// touches nothing in Shopify and writes nothing to the database.
//
// Matching is exact only: case-insensitive SKU first, then exact barcode. No
// prefix, partial, stripped-number or title matching — those linked the wrong
// products before.

export class CsvScopeError extends Error {}

const HEADER_CANDIDATES = {
  sku: ["sku", "item code", "item #", "stock code"],
  barcode: ["barcode", "upc", "ean"],
  quantity: ["quantity", "qty", "order qty", "ordered"],
  name: ["product", "description", "title"],
} as const;

const MAX_INT4 = 2_147_483_647;

function normalizeHeader(h: string): string {
  return h.replace(/^﻿/, "").trim().toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ");
}

function findHeader(headers: string[], candidates: readonly string[]): string | null {
  for (const c of candidates) {
    const hit = headers.find((h) => normalizeHeader(h) === c);
    if (hit !== undefined) return hit;
  }
  return null;
}

type QtyParse = { qty: number | null; unreadable: boolean };

// "$1,234" → 1234. Blank → null. Anything that isn't a whole number (2.5,
// "ten", 1E+3 overflow) → null and flagged unreadable. Never rounded.
export function parseQuantity(raw: string): QtyParse {
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (cleaned === "") return { qty: null, unreadable: false };
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(cleaned)) return { qty: null, unreadable: true };
  const n = Number(cleaned);
  if (!Number.isInteger(n) || Math.abs(n) > MAX_INT4) return { qty: null, unreadable: true };
  return { qty: n, unreadable: false };
}

type ParsedRow = {
  rowNumber: number;
  sku: string;
  barcode: string;
  qty: QtyParse;
  qtyRaw: string;
  values: Record<string, string>;
};

type CacheRow = {
  variantId: string;
  productId: string;
  title: string;
  variantTitle: string;
  sku: string | null;
  barcode: string | null;
  vendor: string | null;
  status: string;
  currentInventory: number;
  cost: Prisma.Decimal | null;
  tracked: boolean;
};

function label(r: CacheRow): string {
  return `${r.title} — ${r.variantTitle}${r.sku ? ` (SKU ${r.sku})` : ""}`;
}

function toScopeVariant(r: CacheRow, referenceQty: number | null, fromCsv: boolean): CsvScopeVariant {
  return {
    variantId: r.variantId,
    productId: r.productId,
    title: r.title,
    variantTitle: r.variantTitle,
    sku: r.sku,
    barcode: r.barcode,
    vendor: r.vendor,
    status: r.status,
    currentInventory: r.currentInventory,
    cost: r.cost == null ? null : Number(r.cost),
    referenceQty,
    fromCsv,
  };
}

export function parseScopeCsv(text: string): {
  headers: string[];
  columns: CsvMatchResult["columns"];
  rows: ParsedRow[];
} {
  const clean = text.replace(/^﻿/, "");
  const parsed = Papa.parse<Record<string, string>>(clean, {
    header: true,
    // Blank rows are dropped below so row numbers still match the file.
    skipEmptyLines: false,
  });
  const headers = (parsed.meta.fields ?? []).filter((h) => h.trim() !== "");
  const columns = {
    sku: findHeader(headers, HEADER_CANDIDATES.sku),
    barcode: findHeader(headers, HEADER_CANDIDATES.barcode),
    quantity: findHeader(headers, HEADER_CANDIDATES.quantity),
    name: findHeader(headers, HEADER_CANDIDATES.name),
  };
  if (!columns.sku && !columns.barcode) {
    throw new CsvScopeError(
      `The CSV needs a SKU column (${HEADER_CANDIDATES.sku.join(", ")}) or a barcode column (${HEADER_CANDIDATES.barcode.join(", ")}).`
    );
  }

  const rows: ParsedRow[] = [];
  parsed.data.forEach((raw, i) => {
    const values: Record<string, string> = {};
    let blank = true;
    for (const h of headers) {
      const v = typeof raw[h] === "string" ? raw[h] : "";
      values[h] = v;
      if (v.trim() !== "") blank = false;
    }
    if (blank) return;
    const qtyRaw = columns.quantity ? values[columns.quantity] : "";
    rows.push({
      rowNumber: i + 2, // header is row 1
      sku: columns.sku ? values[columns.sku].trim() : "",
      barcode: columns.barcode ? values[columns.barcode].trim() : "",
      qty: parseQuantity(qtyRaw),
      qtyRaw,
      values,
    });
  });

  if (rows.length > CSV_SCOPE_MAX_ROWS) {
    throw new CsvScopeError(
      `This file has ${rows.length.toLocaleString()} rows; the limit is ${CSV_SCOPE_MAX_ROWS.toLocaleString()}. Split it into smaller files and run separate stocktakes.`
    );
  }
  if (rows.length === 0) throw new CsvScopeError("The CSV has no rows.");
  return { headers, columns, rows };
}

export async function matchScopeCsv(fileName: string, text: string): Promise<CsvMatchResult> {
  const { headers, columns, rows } = parseScopeCsv(text);
  const db = getDb();

  const skus = [...new Set(rows.map((r) => r.sku.toLowerCase()).filter(Boolean))];
  const barcodes = [...new Set(rows.map((r) => r.barcode).filter(Boolean))];

  // One query for every row: exact case-insensitive SKU or exact barcode.
  // Untracked rows are included so they can be reported as "tracking off".
  const cacheRows =
    skus.length + barcodes.length === 0
      ? []
      : await db.$queryRaw<CacheRow[]>`
          SELECT "variantId", "productId", title, "variantTitle", sku, barcode, vendor,
                 status, "currentInventory", cost, tracked
          FROM "ProductCache"
          WHERE lower(trim(sku)) = ANY(${skus}::text[])
             OR trim(barcode) = ANY(${barcodes}::text[])
        `;

  const bySku = new Map<string, CacheRow[]>();
  const byBarcode = new Map<string, CacheRow[]>();
  for (const r of cacheRows) {
    const s = r.sku?.trim().toLowerCase();
    if (s) bySku.set(s, [...(bySku.get(s) ?? []), r]);
    const b = r.barcode?.trim();
    if (b) byBarcode.set(b, [...(byBarcode.get(b) ?? []), r]);
  }

  const issues: CsvIssueRow[] = [];
  const conflicts: CsvConflict[] = [];
  const unreadableQtyRows: { rowNumber: number; value: string }[] = [];
  const matched = new Map<string, { row: CacheRow; rowNumbers: number[]; quantities: (number | null)[] }>();
  let duplicateRows = 0;

  for (const row of rows) {
    if (row.qty.unreadable) unreadableQtyRows.push({ rowNumber: row.rowNumber, value: row.qtyRaw });

    const skuHits = row.sku ? bySku.get(row.sku.toLowerCase()) ?? [] : [];
    const barcodeHits = row.barcode ? byBarcode.get(row.barcode) ?? [] : [];
    const via: "SKU" | "barcode" | null = skuHits.length > 0 ? "SKU" : barcodeHits.length > 0 ? "barcode" : null;
    const hits = via === "SKU" ? skuHits : barcodeHits;
    const issue = (kind: CsvIssueRow["kind"], reason: string) =>
      issues.push({ rowNumber: row.rowNumber, kind, reason, values: row.values });

    if (!via) {
      if (!row.sku && !row.barcode) {
        issue("UNMATCHED", "No SKU or barcode on this row.");
      } else {
        const what = [row.sku && `SKU "${row.sku}"`, row.barcode && `barcode "${row.barcode}"`].filter(Boolean).join(" / ");
        issue("UNMATCHED", `${what} not found in the last product sync. ${EXCEL_NOTE}`);
      }
      continue;
    }
    if (hits.length > 1) {
      const value = via === "SKU" ? row.sku : row.barcode;
      issue("AMBIGUOUS", `${via} "${value}" matches ${hits.length} variants: ${hits.map(label).join("; ")}. Not guessed.`);
      continue;
    }
    const hit = hits[0];
    if (!hit.tracked) {
      issue("UNTRACKED", `${label(hit)} has inventory tracking turned off in Shopify.`);
      continue;
    }

    if (via === "SKU" && barcodeHits.length > 0 && !barcodeHits.some((b) => b.variantId === hit.variantId)) {
      conflicts.push({
        rowNumber: row.rowNumber,
        sku: row.sku,
        barcode: row.barcode,
        skuVariant: label(hit),
        barcodeVariant: barcodeHits.map(label).join("; "),
      });
    }

    const existing = matched.get(hit.variantId);
    if (existing) {
      duplicateRows++;
      existing.rowNumbers.push(row.rowNumber);
      existing.quantities.push(row.qty.qty);
    } else {
      matched.set(hit.variantId, { row: hit, rowNumbers: [row.rowNumber], quantities: [row.qty.qty] });
    }
  }

  const sumQty = (qs: (number | null)[]): number | null => {
    const known = qs.filter((q): q is number => q != null);
    if (known.length === 0) return null;
    const total = known.reduce((s, q) => s + q, 0);
    return Math.abs(total) > MAX_INT4 ? null : total;
  };

  const duplicates: CsvDuplicate[] = [];
  const variants: CsvScopeVariant[] = [];
  for (const m of matched.values()) {
    const total = sumQty(m.quantities);
    if (m.rowNumbers.length > 1) {
      duplicates.push({ variantId: m.row.variantId, label: label(m.row), rowNumbers: m.rowNumbers, quantities: m.quantities, total });
    }
    variants.push(toScopeVariant(m.row, total, true));
  }

  // Other tracked variants of the matched products, for the
  // "Include all variants of matched products" toggle. One batched query.
  const productIds = [...new Set(variants.map((v) => v.productId))];
  if (productIds.length > 0) {
    const siblings = await db.productCache.findMany({
      where: { productId: { in: productIds }, tracked: true, variantId: { notIn: [...matched.keys()] } },
      select: {
        variantId: true, productId: true, title: true, variantTitle: true, sku: true, barcode: true,
        vendor: true, status: true, currentInventory: true, cost: true, tracked: true,
      },
    });
    for (const s of siblings) variants.push(toScopeVariant(s, null, false));
  }

  variants.sort(
    (a, b) =>
      a.title.localeCompare(b.title) ||
      a.productId.localeCompare(b.productId) ||
      a.variantTitle.localeCompare(b.variantTitle)
  );

  const count = (k: CsvIssueRow["kind"]) => issues.filter((i) => i.kind === k).length;
  return {
    fileName,
    headers,
    columns,
    counts: {
      totalRows: rows.length,
      matched: matched.size,
      unmatched: count("UNMATCHED"),
      duplicate: duplicateRows,
      untracked: count("UNTRACKED"),
      ambiguous: count("AMBIGUOUS"),
      unreadableQty: unreadableQtyRows.length,
      conflicts: conflicts.length,
    },
    issues,
    duplicates,
    conflicts,
    unreadableQtyRows,
    variants,
  };
}
