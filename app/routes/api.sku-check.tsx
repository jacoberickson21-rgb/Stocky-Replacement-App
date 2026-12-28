import type { Route } from "./+types/api.sku-check";
import { requireUserId } from "../session.server";
import { findSkuConflict, describeSkuConflict } from "../services/invoice-shopify-sync.server";

// GET /api/sku-check?sku=ABC&variantId=gid://...&invoiceId=12&lineItemId=34
// Returns { conflict: string | null } — a human-readable reason if the SKU (case-insensitive)
// belongs to a different variant in ProductCache, or to another saved line on the invoice.
export async function loader({ request }: Route.LoaderArgs) {
  await requireUserId(request);
  const url = new URL(request.url);
  const sku = (url.searchParams.get("sku") ?? "").trim();
  if (!sku) return { sku, conflict: null as string | null };
  const variantId = url.searchParams.get("variantId") || null;
  const invoiceIdRaw = url.searchParams.get("invoiceId");
  const lineItemIdRaw = url.searchParams.get("lineItemId");
  const invoiceId = invoiceIdRaw ? Number(invoiceIdRaw) : undefined;
  const lineItemId = lineItemIdRaw ? Number(lineItemIdRaw) : undefined;

  const conflict = await findSkuConflict({
    sku,
    variantId,
    invoiceId: Number.isFinite(invoiceId) ? invoiceId : undefined,
    lineItemId: Number.isFinite(lineItemId) ? lineItemId : undefined,
  });
  return { sku, conflict: conflict ? describeSkuConflict(sku, conflict) : null };
}
