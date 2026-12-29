import type { Prisma } from "@prisma/client";
import { getDb } from "../db.server";
import { getSearchEnrichment, searchProducts, type ProductSearchResult } from "./shopify.server";

// A search result from the whole catalog. Same shape as the live ProductSearchResult,
// except inventoryItemId can be null (ProductCache doesn't store it; it's filled in live
// for the rows shown, and stays null only if that lookup fails).
export type CatalogSearchResult = Omit<ProductSearchResult, "inventoryItemId"> & {
  inventoryItemId: string | null;
  status: string;
};

export type CatalogSearchResponse = {
  results: CatalogSearchResult[];
  total: number; // all matching variants, not just the ones returned
  hasMore: boolean;
  source: "cache" | "live";
};

export const CATALOG_SEARCH_DEFAULT_LIMIT = 50;
export const CATALOG_SEARCH_MAX_LIMIT = 500;

// Every word of the query must appear (case-insensitive, partial) in at least one of
// title, variant title, SKU, barcode or vendor, in any order.
export function catalogSearchWhere(query: string, vendorFilter?: string): Prisma.ProductCacheWhereInput {
  const words = query.trim().split(/\s+/).filter(Boolean);
  const and: Prisma.ProductCacheWhereInput[] = words.map((w) => ({
    OR: [
      { title: { contains: w, mode: "insensitive" } },
      { variantTitle: { contains: w, mode: "insensitive" } },
      { sku: { contains: w, mode: "insensitive" } },
      { barcode: { contains: w, mode: "insensitive" } },
      { vendor: { contains: w, mode: "insensitive" } },
    ],
  }));
  if (vendorFilter) and.push({ vendor: { equals: vendorFilter, mode: "insensitive" } });
  return { AND: and };
}

type CacheRow = {
  variantId: string;
  productId: string;
  inventoryItemId: string | null;
  title: string;
  variantTitle: string;
  sku: string | null;
  barcode: string | null;
  vendor: string | null;
  price: Prisma.Decimal;
  cost: Prisma.Decimal | null;
  currentInventory: number;
  tracked: boolean;
  status: string;
};

const cacheSelect = {
  variantId: true, productId: true, inventoryItemId: true, title: true, variantTitle: true,
  sku: true, barcode: true, vendor: true, price: true, cost: true, currentInventory: true,
  tracked: true, status: true,
} as const;

function finiteOrNull(n: unknown): number | null {
  const v = Number(n);
  return n != null && Number.isFinite(v) ? v : null;
}

function fromCacheRow(r: CacheRow): CatalogSearchResult {
  return {
    productId: r.productId,
    productTitle: r.title || "(untitled product)",
    productOptions: [],
    variantTitle: r.variantTitle || "Default Title",
    variantId: r.variantId,
    sku: r.sku ?? null,
    inventoryItemId: r.inventoryItemId ?? null,
    inventoryQty: r.tracked ? r.currentInventory : null,
    unitCost: finiteOrNull(r.cost),
    price: finiteOrNull(r.price),
    barcode: r.barcode ?? null,
    vendor: r.vendor ?? "",
    status: r.status,
  };
}

export async function searchCatalog(
  query: string,
  vendorFilter: string | undefined,
  limitRaw: number
): Promise<CatalogSearchResponse> {
  const limit = Math.min(Math.max(Math.floor(limitRaw) || CATALOG_SEARCH_DEFAULT_LIMIT, 1), CATALOG_SEARCH_MAX_LIMIT);
  const db = getDb();
  const where = catalogSearchWhere(query, vendorFilter);
  const q = query.trim();

  let rows: CacheRow[] = [];
  let total = 0;
  try {
    const exactWhere: Prisma.ProductCacheWhereInput = {
      AND: [
        { OR: [{ sku: { equals: q, mode: "insensitive" } }, { barcode: { equals: q, mode: "insensitive" } }] },
        ...(vendorFilter ? [{ vendor: { equals: vendorFilter, mode: "insensitive" as const } }] : []),
      ],
    };
    const [count, exact, page] = await Promise.all([
      db.productCache.count({ where }),
      db.productCache.findMany({ where: exactWhere, select: cacheSelect, take: 20 }),
      db.productCache.findMany({ where, select: cacheSelect, orderBy: [{ title: "asc" }, { variantTitle: "asc" }, { variantId: "asc" }], take: limit }),
    ]);
    total = count;
    // Exact SKU/barcode hits first, then everything else alphabetically
    const seen = new Set<string>();
    for (const r of [...exact, ...page]) {
      if (seen.has(r.variantId)) continue;
      seen.add(r.variantId);
      rows.push(r);
    }
    rows = rows.slice(0, limit);
  } catch (err) {
    console.error("[catalog search] ProductCache query failed, falling back to live Shopify:", err);
    rows = [];
    total = 0;
  }

  // Nothing in the cache (e.g. a product created after the last sync): use live Shopify.
  if (rows.length === 0) {
    const live = await searchProducts(q, vendorFilter);
    return {
      results: live.map((r) => ({ ...r, status: "ACTIVE" })),
      total: live.length,
      hasMore: false,
      source: "live",
    };
  }

  let results = rows.map(fromCacheRow);

  // Fill in what the cache lacks (inventoryItemId, product options) and refresh
  // SKU/barcode/price/cost from Shopify for just the rows being shown.
  try {
    const enrichment = await getSearchEnrichment(
      results.map((r) => r.variantId),
      [...new Set(results.map((r) => r.productId))]
    );
    results = results
      .filter((r) => enrichment.variants.has(r.variantId)) // drop variants deleted in Shopify since the last sync
      .map((r) => {
        const live = enrichment.variants.get(r.variantId)!;
        return {
          ...r,
          inventoryItemId: live.inventoryItemId ?? r.inventoryItemId,
          sku: live.sku,
          barcode: live.barcode,
          price: live.price ?? r.price,
          unitCost: live.unitCost ?? r.unitCost,
          productOptions: enrichment.productOptions.get(r.productId) ?? [],
        };
      });
  } catch (err) {
    console.error("[catalog search] live enrichment failed; showing cached values:", err);
  }

  return { results, total, hasMore: total > rows.length, source: "cache" };
}
