import { data } from "react-router";
import type { Route } from "./+types/api.shopify.products";
import { requireUserId } from "../session.server";
import { searchProducts } from "../services/shopify.server";
import { CATALOG_SEARCH_DEFAULT_LIMIT, searchCatalog } from "../services/product-search.server";

export async function loader({ request }: Route.LoaderArgs) {
  await requireUserId(request);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  const vendorName = (url.searchParams.get("vendorName") ?? "").trim() || undefined;

  // source=catalog: whole-catalog search over ProductCache (manual invoice builder).
  // Responds with { results, total, hasMore, source }. Without it: the original live
  // Shopify search (array response), still used by the other screens.
  if (url.searchParams.get("source") === "catalog") {
    if (q.length < 2) return data({ results: [], total: 0, hasMore: false, source: "cache" as const }, { status: 200 });
    const limit = Number(url.searchParams.get("limit") ?? CATALOG_SEARCH_DEFAULT_LIMIT);
    try {
      return data(await searchCatalog(q, vendorName, limit), { status: 200 });
    } catch (err) {
      console.error("[api] catalog search failed:", err);
      return data({ results: [], total: 0, hasMore: false, source: "cache" as const, error: "Search failed" }, { status: 200 });
    }
  }

  if (q.length < 2) {
    return data([], { status: 200 });
  }
  try {
    const results = await searchProducts(q, vendorName);
    console.log("[api] search results:", JSON.stringify(results.slice(0, 2), null, 2));
    if (results.length > 0) {
      console.log(`[api] first result price: ${results[0].price} (sku: ${results[0].sku})`);
    }
    return data(results, { status: 200 });
  } catch {
    return data([], { status: 200 });
  }
}
