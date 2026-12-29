import { redirect, data } from "react-router";
import { Link, Form, useNavigation, useFetcher } from "react-router";
import { useState, useEffect, useRef } from "react";
import { Plus, RefreshCw, Search, X } from "lucide-react";
import type { Route } from "./+types/invoices.$id.edit";
import { getDb } from "../db.server";
import { requireUserId } from "../session.server";
import type { ProductSearchResult } from "../services/shopify.server";
import { logFailure } from "../services/failure-log.server";
import { createDraftProduct, createDraftProductWithVariants, updateInventoryItemCost, updateVariantPrice } from "../services/shopify.server";
import type { DraftProductVariantInput } from "../services/shopify.server";
import { findSkuConflict } from "../services/invoice-shopify-sync.server";
import { SkuEditor, duplicateSkuLineKeys } from "../components/SkuEditor";
import { SimpleBarcodeInput, BarcodeIcon } from "../components/SimpleBarcodeInput";
import { lineTotal, formatCurrency } from "../utils/money";

// ── Loader ────────────────────────────────────────────────────────────────────

export async function loader({ request, params }: Route.LoaderArgs) {
  await requireUserId(request);
  const id = Number(params.id);
  const db = getDb();
  const [invoice, vendors, suppliers] = await Promise.all([
    db.invoice.findUnique({
      where: { id },
      include: { vendor: true, lineItems: { orderBy: { id: "asc" } } },
    }),
    db.vendor.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, shopifyVendorName: true, supplierId: true } }),
    db.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);

  if (!invoice) throw new Response("Not Found", { status: 404 });
  if (!["ORDERED", "RECEIVED", "PAID"].includes(invoice.status)) return redirect(`/invoices/${id}`);

  const headerOnlyMode = invoice.status !== "ORDERED";

  // Shopify's current SKU per linked variant — the baseline for "Also update SKU in Shopify"
  const linkedVariantIds = [...new Set(invoice.lineItems.map((i) => i.shopifyVariantId).filter((v): v is string => !!v))];
  const shopifySkuByVariantId = new Map<string, string>();
  if (linkedVariantIds.length > 0) {
    const rows = await db.productCache.findMany({
      where: { variantId: { in: linkedVariantIds } },
      select: { variantId: true, sku: true },
    });
    for (const r of rows) shopifySkuByVariantId.set(r.variantId, r.sku ?? "");
  }

  return {
    invoice: {
      ...invoice,
      total: Number(invoice.total),
      shippingCost: invoice.shippingCost !== null ? Number(invoice.shippingCost) : null,
      adjustments: invoice.adjustments !== null ? Number(invoice.adjustments) : null,
      invoiceDate: invoice.invoiceDate ? invoice.invoiceDate.toISOString().slice(0, 10) : null,
      dueDate: invoice.dueDate ? invoice.dueDate.toISOString().slice(0, 10) : null,
      lineItems: invoice.lineItems.map((item) => ({
        ...item,
        unitCost: Number(item.unitCost),
        retailPrice: item.retailPrice !== null ? Number(item.retailPrice) : null,
        shopifySku: item.shopifyVariantId ? shopifySkuByVariantId.get(item.shopifyVariantId) ?? item.sku ?? "" : "",
      })),
    },
    vendors,
    suppliers,
    headerOnlyMode,
  };
}

// ── Action ────────────────────────────────────────────────────────────────────

export async function action({ request, params }: Route.ActionArgs) {
  const userId = await requireUserId(request);
  const id = Number(params.id);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "updateInvoice") {
    const headerOnlyMode = form.get("headerOnlyMode") === "true";
    const vendorIdStr = String(form.get("vendorId") ?? "").trim();
    const vendorId = vendorIdStr ? Number(vendorIdStr) : null;
    const supplierIdRaw = String(form.get("supplierId") ?? "").trim();
    const invoiceNumber = String(form.get("invoiceNumber") ?? "").trim();
    const invoiceDateRaw = String(form.get("invoiceDate") ?? "").trim();
    const paymentTermsRaw = String(form.get("paymentTerms") ?? "").trim();
    const paymentTermsNotesRaw = String(form.get("paymentTermsNotes") ?? "").trim();
    const dueDateRaw = String(form.get("dueDate") ?? "").trim();
    const shippingCostRaw = String(form.get("shippingCost") ?? "0");
    const adjustmentsRaw = String(form.get("adjustments") ?? "0");
    const lineItemsRaw = String(form.get("lineItems") ?? "[]");

    type EditLineItem = {
      dbId: number | null;
      sku: string;
      description: string;
      quantity: number;
      unitCost: number;
      retailPrice: number | null;
      variantId: string | null;
      inventoryItemId: string | null;
      updateShopifyCost: boolean;
      updateShopifyPrice: boolean;
      productGroupKey: string | null;
      variantOptions: { name: string; value: string }[] | null;
      productTitle: string | null;
      variantTitle: string | null;
      barcode: string;
      shopifySku?: string;
      pushSkuToShopify?: boolean;
    };

    let lineItems: EditLineItem[] = [];
    try {
      const parsed = JSON.parse(lineItemsRaw);
      if (Array.isArray(parsed)) lineItems = parsed.map((item: EditLineItem) => ({ ...item, sku: String(item.sku ?? "").trim() }));
    } catch {
      return data({ error: "Invalid line items." }, { status: 400 });
    }

    if (!headerOnlyMode) {
      // Existing lines: compare against the saved SKU; new lines: against Shopify's SKU
      const savedLines = await getDb().invoiceLineItem.findMany({ where: { invoiceId: id }, select: { id: true, sku: true } });
      const savedSkuById = new Map(savedLines.map((l) => [l.id, (l.sku ?? "").trim()]));
      const blanked = lineItems.find((i) => {
        if (!i.variantId || i.sku) return false;
        const baseline = i.dbId !== null ? savedSkuById.get(i.dbId) ?? "" : (i.shopifySku ?? "").trim();
        return baseline !== "";
      });
      if (blanked) {
        return data({ error: `SKU can't be blank on a linked line (${blanked.description}).` }, { status: 400 });
      }
    }

    // Opt-in SKU push flag: linked line, changed non-blank SKU, no duplicate line, no
    // other variant owning it. The push itself (after receive) re-checks all of this.
    const pushSkuFlags = await Promise.all(
      lineItems.map(async (item) => {
        if (!item.pushSkuToShopify || !item.variantId || !item.sku) return false;
        if (item.sku === (item.shopifySku ?? "").trim()) return false;
        const lower = item.sku.toLowerCase();
        if (lineItems.some((o) => o !== item && o.sku.toLowerCase() === lower && o.variantId !== item.variantId)) return false;
        return (await findSkuConflict({ sku: item.sku, variantId: item.variantId })) === null;
      })
    );
    const pushSkuFlagByItem = new Map(lineItems.map((item, idx) => [item, pushSkuFlags[idx]]));

    if (!invoiceNumber || (!vendorId && !supplierIdRaw) || (!headerOnlyMode && lineItems.length === 0)) {
      return data({ error: "Invoice number and at least one line item are required. Select a Vendor or Supplier." }, { status: 400 });
    }

    const shippingCostVal = parseFloat(shippingCostRaw) || 0;
    const adjustmentsVal = parseFloat(adjustmentsRaw) || 0;
    const invoiceDate = invoiceDateRaw ? new Date(invoiceDateRaw) : null;
    const paymentTerms = paymentTermsRaw || null;
    const paymentTermsNotes = paymentTermsNotesRaw || null;
    const dueDate = dueDateRaw ? new Date(dueDateRaw) : null;
    const supplierId = supplierIdRaw ? Number(supplierIdRaw) : null;

    const db = getDb();

    let total: number;
    if (headerOnlyMode) {
      const existing = await db.invoice.findUnique({ where: { id }, select: { total: true, shippingCost: true, adjustments: true } });
      const existingSubtotal = Number(existing?.total ?? 0) - Number(existing?.shippingCost ?? 0) - Number(existing?.adjustments ?? 0);
      total = existingSubtotal + shippingCostVal + adjustmentsVal;
    } else {
      const subtotal = lineItems.reduce((sum, i) => sum + i.quantity * i.unitCost, 0);
      total = subtotal + shippingCostVal + adjustmentsVal;
    }

    // Determine which existing line item IDs to keep
    const keptDbIds = new Set(lineItems.filter((i) => i.dbId !== null).map((i) => i.dbId as number));

    await db.$transaction(async (tx) => {
      // Update invoice header
      await tx.invoice.update({
        where: { id },
        data: {
          vendorId,
          supplierId,
          invoiceNumber,
          invoiceDate,
          paymentTerms,
          paymentTermsNotes,
          dueDate,
          total,
          shippingCost: shippingCostVal || null,
          adjustments: adjustmentsVal || null,
        },
      });

      if (!headerOnlyMode) {
        // Delete removed line items
        const existingItems = await tx.invoiceLineItem.findMany({ where: { invoiceId: id }, select: { id: true } });
        const toDelete = existingItems.filter((e) => !keptDbIds.has(e.id)).map((e) => e.id);
        if (toDelete.length > 0) {
          await tx.invoiceLineItem.deleteMany({ where: { id: { in: toDelete } } });
        }

        // Update existing, create new
        for (const item of lineItems) {
          if (item.dbId !== null) {
            await tx.invoiceLineItem.update({
              where: { id: item.dbId },
              data: {
                quantityOrdered: item.quantity,
                unitCost: item.unitCost,
                retailPrice: item.retailPrice ?? null,
                sku: item.sku || null,
                barcode: item.barcode || null,
                pushSkuToShopify: pushSkuFlagByItem.get(item) ?? false,
              },
            });
          } else {
            await tx.invoiceLineItem.create({
              data: {
                invoiceId: id,
                vendorId,
                sku: item.sku || null,
                description: item.description,
                quantityOrdered: item.quantity,
                unitCost: item.unitCost,
                retailPrice: item.retailPrice ?? null,
                barcode: item.barcode || null,
                pushSkuToShopify: pushSkuFlagByItem.get(item) ?? false,
                shopifyProductTitle: item.variantTitle || (item.variantId ? item.description : null),
                shopifyVariantId: item.variantId ?? null,
                shopifyInventoryItemId: item.inventoryItemId ?? null,
              },
            });
          }
        }
      }

      await tx.auditLog.create({
        data: { userId, action: "INVOICE_UPDATED", details: `Invoice #${invoiceNumber} updated`, vendorId },
      });
    });

    if (!headerOnlyMode) {
    // Update Shopify costs for items that opted in
    for (const item of lineItems) {
      if (item.updateShopifyCost && item.inventoryItemId) {
        try {
          await updateInventoryItemCost(item.inventoryItemId, item.unitCost);
        } catch (err) {
          await logFailure(
            "shopify:set-cost",
            item.sku || item.description,
            `Cost update failed for inventoryItem ${item.inventoryItemId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    // Push updated retail prices to Shopify for items where "Also update in Shopify" was checked
    const priceUpdateVariantIds = lineItems
      .filter((i) => i.updateShopifyPrice && i.variantId && i.retailPrice != null)
      .map((i) => i.variantId!);
    const priceUpdateCacheEntries = priceUpdateVariantIds.length
      ? await db.productCache.findMany({
          where: { variantId: { in: priceUpdateVariantIds } },
          select: { variantId: true, productId: true },
        })
      : [];
    const productIdByVariantId = new Map(priceUpdateCacheEntries.map((e) => [e.variantId, e.productId]));
    for (const item of lineItems) {
      if (item.updateShopifyPrice && item.variantId && item.retailPrice != null) {
        try {
          await updateVariantPrice(productIdByVariantId.get(item.variantId) ?? "", item.variantId, item.retailPrice.toFixed(2), null);
        } catch (err) {
          await logFailure(
            "shopify:set-price",
            item.sku || item.description,
            `Price update failed for variant ${item.variantId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    // Create skeleton Shopify products for new unlinked items
    const newUnlinked = lineItems.filter((i) => i.dbId === null && !i.variantId);
    if (newUnlinked.length > 0) {
      const vendorRecord = vendorId ? await db.vendor.findUnique({ where: { id: vendorId }, select: { name: true } }) : null;
      const vendorName = vendorRecord?.name ?? "";

      const groups = new Map<string, EditLineItem[]>();
      for (const item of newUnlinked) {
        const key = item.productGroupKey ?? `__solo__${item.description}`;
        const g = groups.get(key) ?? [];
        g.push(item);
        groups.set(key, g);
      }

      for (const [, groupItems] of groups) {
        const isSingle = groupItems.length === 1 && !groupItems[0].productGroupKey;
        const savedItems = await db.invoiceLineItem.findMany({
          where: { invoiceId: id, description: { in: groupItems.map((i) => i.description) }, shopifyVariantId: null },
          select: { id: true, unitCost: true, retailPrice: true, description: true },
        });

        if (isSingle) {
          const item = groupItems[0];
          const saved = savedItems.find((s) => s.description === item.description);
          if (!saved) continue;
          try {
            const product = await createDraftProduct({
              title: item.description,
              sku: item.sku || undefined,
              vendor: vendorName,
              costPrice: saved.unitCost.toNumber(),
              retailPrice: saved.retailPrice ? saved.retailPrice.toNumber() : undefined,
            });
            const variant = product.variants[0];
            if (variant) {
              await db.invoiceLineItem.update({
                where: { id: saved.id },
                data: { shopifyVariantId: variant.id, shopifyInventoryItemId: variant.inventoryItemId, shopifyProductTitle: product.title },
              });
            }
          } catch (err) {
            await logFailure("shopify:create-product", item.sku || item.description, `Skeleton product creation failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          const productTitle = groupItems[0].productTitle ?? groupItems[0].description;
          const optionNames = [...new Set(groupItems.flatMap((i) => (i.variantOptions ?? []).map((o) => o.name)))];
          const options = optionNames.map((name) => ({
            name,
            values: [...new Set(groupItems.flatMap((i) => (i.variantOptions ?? []).filter((o) => o.name === name).map((o) => o.value)))],
          }));
          const variantInputs: DraftProductVariantInput[] = groupItems.map((item) => {
            const saved = savedItems.find((s) => s.description === item.description);
            return {
              sku: item.sku || undefined,
              optionValues: item.variantOptions ?? [],
              price: saved?.retailPrice ? saved.retailPrice.toNumber() : (item.retailPrice ?? 0),
              costPrice: saved?.unitCost.toNumber() ?? item.unitCost,
            };
          });
          try {
            const product = await createDraftProductWithVariants({ title: productTitle, vendor: vendorName, options, variants: variantInputs });
            for (let vi = 0; vi < product.variants.length; vi++) {
              const shopifyVariant = product.variants[vi];
              const entry = shopifyVariant.sku
                ? groupItems.find((i) => i.sku === shopifyVariant.sku)
                : groupItems[vi];
              if (entry) {
                const saved = savedItems.find((s) => s.description === entry.description);
                if (saved) {
                  await db.invoiceLineItem.update({
                    where: { id: saved.id },
                    data: { shopifyVariantId: shopifyVariant.id, shopifyInventoryItemId: shopifyVariant.inventoryItemId, shopifyProductTitle: product.title },
                  });
                }
              }
            }
          } catch (err) {
            await logFailure("shopify:create-product", productTitle, `Skeleton multi-variant product creation failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }
    } // end if (!headerOnlyMode)

    return redirect(`/invoices/${id}`);
  }

  return redirect(`/invoices/${id}`);
}

// ── Component helpers ─────────────────────────────────────────────────────────

const PAYMENT_TERMS_LABELS: Record<string, string> = {
  NET30: "Net 30",
  NET60: "Net 60",
  NET90: "Net 90",
  DUE_ON_RECEIPT: "Due on Receipt",
  CUSTOM: "Custom",
};

function PaymentTermsFields({
  initialInvoiceDate = "",
  initialPaymentTerms = "",
  initialDueDate = "",
  onInvoiceDateChange,
  onPaymentTermsChange,
  onDueDateChange,
}: {
  initialInvoiceDate?: string;
  initialPaymentTerms?: string;
  initialDueDate?: string;
  onInvoiceDateChange?: (v: string) => void;
  onPaymentTermsChange?: (v: string) => void;
  onDueDateChange?: (v: string) => void;
}) {
  const [invoiceDate, setInvoiceDate] = useState(initialInvoiceDate);
  const [paymentTerms, setPaymentTerms] = useState(initialPaymentTerms);
  const [dueDate, setDueDate] = useState(initialDueDate);

  useEffect(() => {
    if (!paymentTerms || paymentTerms === "CUSTOM") return;
    if (paymentTerms === "DUE_ON_RECEIPT") {
      const t = new Date();
      const computed = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
      setDueDate(computed);
      return;
    }
    if (!invoiceDate) { setDueDate(""); return; }
    const days = paymentTerms === "NET30" ? 30 : paymentTerms === "NET60" ? 60 : 90;
    const [y, m, d] = invoiceDate.split("-").map(Number);
    const result = new Date(y, m - 1, d + days);
    setDueDate(`${result.getFullYear()}-${String(result.getMonth() + 1).padStart(2, "0")}-${String(result.getDate()).padStart(2, "0")}`);
  }, [paymentTerms, invoiceDate]);

  useEffect(() => { onInvoiceDateChange?.(invoiceDate); }, [invoiceDate]);
  useEffect(() => { onPaymentTermsChange?.(paymentTerms); }, [paymentTerms]);
  useEffect(() => { onDueDateChange?.(dueDate); }, [dueDate]);

  const isAutoDate = ["NET30", "NET60", "NET90", "DUE_ON_RECEIPT"].includes(paymentTerms);

  return (
    <>
      <div className="ie-field">
        <label className="ie-label" htmlFor="ie-invoice-date">Invoice Date</label>
        <input
          id="ie-invoice-date"
          name="invoiceDate"
          type="date"
          value={invoiceDate}
          onChange={(e) => setInvoiceDate(e.target.value)}
          className="ie-input ie-mono"
        />
      </div>
      <div className="ie-field">
        <label className="ie-label" htmlFor="ie-payment-terms">Payment Terms</label>
        <select
          id="ie-payment-terms"
          name="paymentTerms"
          value={paymentTerms}
          onChange={(e) => setPaymentTerms(e.target.value)}
          className="ie-input"
        >
          <option value="">— None —</option>
          <option value="NET30">Net 30</option>
          <option value="NET60">Net 60</option>
          <option value="NET90">Net 90</option>
          <option value="DUE_ON_RECEIPT">Due on Receipt</option>
          <option value="CUSTOM">Custom</option>
        </select>
      </div>
      <div className="ie-field">
        <label className="ie-label" htmlFor="ie-due-date">Due Date</label>
        <input
          id="ie-due-date"
          name="dueDate"
          type="date"
          value={dueDate}
          onChange={(e) => { if (!isAutoDate) setDueDate(e.target.value); }}
          readOnly={isAutoDate}
          className="ie-input ie-mono"
        />
      </div>
    </>
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────

type Vendor = { id: number; name: string; shopifyVendorName: string | null; supplierId: number | null };
type Supplier = { id: number; name: string };

type LineItemRow = {
  key: string;
  dbId: number | null;
  sku: string;
  description: string;
  quantity: number;
  unitCost: number;
  retailPrice: number | null;
  shopifyCost: number | null;
  updateShopifyCost: boolean;
  updateShopifyPrice: boolean;
  variantId: string | null;
  inventoryItemId: string | null;
  productGroupKey: string | null;
  variantOptions: { name: string; value: string }[] | null;
  productTitle: string | null;
  variantTitle: string | null;
  barcode: string;
  vendor: string | null;
  shopifySku: string;
  pushSkuToShopify: boolean;
  // SKU as saved on the line (existing lines) — baseline for the "don't blank" rule
  savedSku?: string;
};

// ── Page component ────────────────────────────────────────────────────────────

export default function InvoiceEditPage({ loaderData }: Route.ComponentProps) {
  const { invoice, vendors, suppliers, headerOnlyMode } = loaderData as { invoice: typeof loaderData.invoice; vendors: Vendor[]; suppliers: Supplier[]; headerOnlyMode: boolean };
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const keyCounter = useRef(invoice.lineItems.length);

  // Pre-populate from existing invoice
  const [lineItems, setLineItems] = useState<LineItemRow[]>(() =>
    invoice.lineItems.map((item, i) => ({
      key: String(i),
      dbId: item.id,
      sku: item.sku ?? "",
      description: item.description,
      quantity: item.quantityOrdered,
      unitCost: item.unitCost,
      retailPrice: item.retailPrice,
      shopifyCost: null,
      updateShopifyCost: false,
      updateShopifyPrice: false,
      variantId: item.shopifyVariantId,
      inventoryItemId: item.shopifyInventoryItemId,
      productGroupKey: null,
      variantOptions: null,
      productTitle: null,
      variantTitle: item.shopifyProductTitle,
      barcode: item.barcode ?? "",
      vendor: invoice.vendor?.name ?? null,
      shopifySku: item.shopifySku,
      pushSkuToShopify: item.pushSkuToShopify,
      savedSku: item.sku ?? "",
    }))
  );

  const [selectedVendorId, setSelectedVendorId] = useState(String(invoice.vendorId ?? ""));
  const [selectedSupplierId, setSelectedSupplierId] = useState(invoice.supplierId ? String(invoice.supplierId) : "");
  const [invoiceNumber, setInvoiceNumber] = useState(invoice.invoiceNumber);
  const [invoiceDate, setInvoiceDate] = useState(invoice.invoiceDate ?? "");
  const [paymentTerms, setPaymentTerms] = useState(invoice.paymentTerms ?? "");
  const [dueDate, setDueDate] = useState(invoice.dueDate ?? "");
  const [shippingCost, setShippingCost] = useState(invoice.shippingCost != null ? String(invoice.shippingCost) : "0");
  const [adjustments, setAdjustments] = useState(invoice.adjustments != null ? String(invoice.adjustments) : "0");
  const [paymentTermsNotes, setPaymentTermsNotes] = useState((invoice as { paymentTermsNotes?: string | null }).paymentTermsNotes ?? "");
  const [ptfKey] = useState(0);

  const filteredVendors = selectedSupplierId
    ? vendors.filter((v) => v.supplierId === Number(selectedSupplierId))
    : vendors;

  const shopifyVendorNames = [...new Set(
    vendors.map((v) => v.shopifyVendorName).filter((n): n is string => !!n)
  )].sort();

  // Shopify product search
  const searchFetcher = useFetcher<ProductSearchResult[]>();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchVendorFilter, setSearchVendorFilter] = useState("");
  const [showDropdown, setShowDropdown] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const searchResults: ProductSearchResult[] = Array.isArray(searchFetcher.data) ? searchFetcher.data : [];
  const isSearching = searchFetcher.state === "loading";

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchDropdownRef = useRef<HTMLDivElement>(null);

  // The results dropdown always opens below the input. If its bottom would fall past the
  // bottom of the window, scroll the page down just enough to show it (one-off, on open/results).
  useEffect(() => {
    if (!showDropdown) return;
    const el = searchDropdownRef.current;
    if (!el) return;
    const overflow = el.getBoundingClientRect().bottom - window.innerHeight;
    if (overflow > 0) window.scrollBy({ top: overflow + 8 });
  }, [showDropdown, searchFetcher.data]);

  // After adding an item: keep the search box focused so the next add needs no clicking.
  // Plain focus() lets the browser bring the input into view if it's off-screen.
  function refocusSearch() {
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  }

  useEffect(() => {
    if (searchQuery.length < 2) { setShowDropdown(false); return; }
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: searchQuery });
      if (searchVendorFilter) params.set("vendorName", searchVendorFilter);
      searchFetcher.load(`/api/shopify/products?${params.toString()}`);
      setShowDropdown(true);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery, searchVendorFilter]);

  // Group search results by product
  type GroupedResult = { productId: string; productTitle: string; variants: ProductSearchResult[] };
  const groupedResults: GroupedResult[] = [];
  const seenProducts = new Map<string, GroupedResult>();
  for (const r of searchResults) {
    let g = seenProducts.get(r.productId);
    if (!g) {
      g = { productId: r.productId, productTitle: r.productTitle, variants: [] };
      seenProducts.set(r.productId, g);
      groupedResults.push(g);
    }
    g.variants.push(r);
  }

  function addShopifyItem(result: ProductSearchResult) {
    setLineItems((prev) => [
      ...prev,
      {
        key: String(++keyCounter.current),
        dbId: null,
        sku: result.sku ?? "",
        description: result.productTitle,
        quantity: 1,
        unitCost: result.unitCost ?? 0,
        retailPrice: result.price ?? null,
        shopifyCost: result.unitCost,
        updateShopifyCost: false,
        updateShopifyPrice: false,
        variantId: result.variantId,
        inventoryItemId: result.inventoryItemId,
        productGroupKey: null,
        variantOptions: null,
        productTitle: null,
        variantTitle: result.variantTitle !== "Default Title" ? result.variantTitle : null,
        barcode: result.barcode ?? "",
        vendor: result.vendor || null,
        shopifySku: result.sku ?? "",
        pushSkuToShopify: false,
      },
    ]);
    setSearchQuery("");
    setShowDropdown(false);
    refocusSearch();
  }

  function toggleSelection(variantId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(variantId)) next.delete(variantId);
      else next.add(variantId);
      return next;
    });
  }

  function addSelected() {
    const toAdd = searchResults.filter((r) => selectedIds.has(r.variantId));
    if (toAdd.length === 0) return;
    setLineItems((prev) => [
      ...prev,
      ...toAdd.map((result) => ({
        key: String(++keyCounter.current),
        dbId: null as number | null,
        sku: result.sku ?? "",
        description: result.productTitle,
        quantity: 1,
        unitCost: result.unitCost ?? 0,
        retailPrice: result.price ?? null,
        shopifyCost: result.unitCost,
        updateShopifyCost: false,
        updateShopifyPrice: false,
        variantId: result.variantId,
        inventoryItemId: result.inventoryItemId,
        productGroupKey: null as string | null,
        variantOptions: null as { name: string; value: string }[] | null,
        productTitle: null as string | null,
        variantTitle: result.variantTitle !== "Default Title" ? result.variantTitle : null,
        barcode: result.barcode ?? "",
        vendor: result.vendor || null,
        shopifySku: result.sku ?? "",
        pushSkuToShopify: false,
      })),
    ]);
    setSelectedIds(new Set());
    setSearchQuery("");
    setShowDropdown(false);
    refocusSearch();
  }

  function removeItem(key: string) {
    setLineItems((prev) => prev.filter((item) => item.key !== key));
  }

  function updateItem(key: string, field: "quantity" | "unitCost", value: number) {
    setLineItems((prev) => prev.map((item) => (item.key === key ? { ...item, [field]: value } : item)));
  }

  function updateItemSku(key: string, value: string) {
    setLineItems((prev) => prev.map((item) => (item.key === key ? { ...item, sku: value } : item)));
  }

  function updateItemPushSku(key: string, checked: boolean) {
    setLineItems((prev) => prev.map((item) => (item.key === key ? { ...item, pushSkuToShopify: checked } : item)));
  }

  const dupSkuLineKeys = duplicateSkuLineKeys(lineItems);

  function updateItemRetailPrice(key: string, value: number | null) {
    setLineItems((prev) => prev.map((item) => (item.key === key ? { ...item, retailPrice: value } : item)));
  }

  function updateItemBarcode(key: string, value: string) {
    setLineItems((prev) => prev.map((item) => (item.key === key ? { ...item, barcode: value } : item)));
  }

  function toggleUpdateShopifyCost(key: string) {
    setLineItems((prev) =>
      prev.map((item) => (item.key === key ? { ...item, updateShopifyCost: !item.updateShopifyCost } : item))
    );
  }

  function toggleUpdateShopifyPrice(key: string) {
    setLineItems((prev) =>
      prev.map((item) => (item.key === key ? { ...item, updateShopifyPrice: !item.updateShopifyPrice } : item))
    );
  }

  const subtotal = lineItems.reduce((s, i) => s + i.quantity * i.unitCost, 0);
  const shippingVal = parseFloat(shippingCost) || 0;
  const adjustmentsVal = parseFloat(adjustments) || 0;
  const grandTotal = subtotal + shippingVal + adjustmentsVal;

  // Summary (display only, derived from the same state)
  const totalUnits = lineItems.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
  const pricedLines = lineItems.filter((i) => i.retailPrice != null && i.retailPrice > 0);
  const revenue = pricedLines.reduce((s, i) => s + i.quantity * (i.retailPrice ?? 0), 0);
  const pricedCost = pricedLines.reduce((s, i) => s + i.quantity * i.unitCost, 0);
  const blendedMargin = revenue !== 0 && Number.isFinite(revenue) ? ((revenue - pricedCost) / revenue) * 100 : null;
  const syncCount = lineItems.filter((i) => i.updateShopifyPrice).length;
  const signed = (v: number) => (v < 0 ? `-${formatCurrency(-v)}` : formatCurrency(v));

  return (
    <main className="ie-page">
      <div className="ie-crumbs">
        <Link to={`/invoices/${invoice.id}`}>← {invoice.invoiceNumber}</Link>
        <span className="ie-sep">/</span>
        <h2>{headerOnlyMode ? "Edit Invoice Details" : "Edit Invoice"}</h2>
      </div>

      <Form method="post" className="ie-layout">
        <input type="hidden" name="intent" value="updateInvoice" />
        <input type="hidden" name="headerOnlyMode" value={headerOnlyMode ? "true" : "false"} />
        <input type="hidden" name="lineItems" value={JSON.stringify(lineItems)} />
        <input type="hidden" name="shippingCost" value={shippingCost} />
        <input type="hidden" name="adjustments" value={adjustments} />

        {/* Summary: strip above the main column below 1500px, sticky right rail above */}
        <aside className="ie-card ie-summary" aria-label="Invoice summary" data-testid="edit-summary">
          <div className="ie-sum-title">Summary</div>
          <dl className="ie-sum-rows">
            <div className="ie-sum-row"><dt>Subtotal</dt><dd data-testid="sum-subtotal">{formatCurrency(subtotal)}</dd></div>
            <div className="ie-sum-row"><dt>Shipping</dt><dd data-testid="sum-shipping">{signed(shippingVal)}</dd></div>
            <div className="ie-sum-row"><dt>Adjustments</dt><dd data-testid="sum-adjustments">{signed(adjustmentsVal)}</dd></div>
            <div className="ie-sum-row ie-sum-total"><dt>Total</dt><dd data-testid="sum-total">{signed(grandTotal)}</dd></div>
          </dl>
          <div className="ie-tiles">
            <div className="ie-tile">
              <div className="ie-tile-label">Blended margin</div>
              <div className={`ie-tile-value ${blendedMargin === null ? "" : marginTone(blendedMargin)}`} data-testid="sum-margin">
                {blendedMargin === null ? "—" : `${blendedMargin.toFixed(1)}%`}
              </div>
            </div>
            <div className="ie-tile"><div className="ie-tile-label">Units</div><div className="ie-tile-value" data-testid="sum-units">{totalUnits}</div></div>
            <div className="ie-tile"><div className="ie-tile-label">Lines</div><div className="ie-tile-value" data-testid="sum-lines">{lineItems.length}</div></div>
            <div className="ie-tile"><div className="ie-tile-label">Shopify sync</div><div className="ie-tile-value" data-testid="sum-sync">{syncCount}</div></div>
          </div>
          <div className="ie-sum-actions">
            <button
              type="submit"
              disabled={isSubmitting || (!headerOnlyMode && lineItems.length === 0)}
              className="ie-btn ie-btn-primary"
            >
              {isSubmitting ? "Saving…" : "Save changes"}
            </button>
            <Link to={`/invoices/${invoice.id}`} className="ie-btn ie-btn-secondary">
              Cancel
            </Link>
          </div>
        </aside>

        <div className="ie-main">
          {/* Header fields */}
          <div className="ie-card ie-fields-card">
            <input type="hidden" name="supplierId" value={selectedSupplierId} />
            <div className={`ie-fields ie-fields--ident${suppliers.length > 0 ? " has-supplier" : ""}`}>
              {suppliers.length > 0 && (
                <div className="ie-field">
                  <label className="ie-label" htmlFor="ie-supplier">Supplier</label>
                  <select
                    id="ie-supplier"
                    value={selectedSupplierId}
                    onChange={(e) => {
                      setSelectedSupplierId(e.target.value);
                      setSelectedVendorId("");
                    }}
                    className="ie-input"
                  >
                    <option value="">— None —</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={String(s.id)}>{s.name}</option>
                    ))}
                  </select>
                </div>
              )}

              <div className="ie-field">
                <label className="ie-label" htmlFor="ie-vendor">
                  Vendor<span className="ie-req">*</span>
                </label>
                <select
                  id="ie-vendor"
                  name="vendorId"
                  value={selectedVendorId}
                  onChange={(e) => setSelectedVendorId(e.target.value)}
                  className="ie-input"
                >
                  <option value="" disabled>Select a vendor…</option>
                  {filteredVendors.map((v) => (
                    <option key={v.id} value={String(v.id)}>{v.name}</option>
                  ))}
                </select>
              </div>

              <div className="ie-field">
                <label className="ie-label" htmlFor="ie-invoice-number">
                  Invoice Number<span className="ie-req">*</span>
                </label>
                <input
                  id="ie-invoice-number"
                  name="invoiceNumber"
                  type="text"
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  className="ie-input ie-mono"
                />
              </div>

              <PaymentTermsFields
                key={ptfKey}
                initialInvoiceDate={invoiceDate}
                initialPaymentTerms={paymentTerms}
                initialDueDate={dueDate}
                onInvoiceDateChange={setInvoiceDate}
                onPaymentTermsChange={setPaymentTerms}
                onDueDateChange={setDueDate}
              />
            </div>

            <div className="ie-fields ie-fields--money">
              <div className="ie-field">
                <label className="ie-label" htmlFor="ie-shipping">Shipping Cost</label>
                <input
                  id="ie-shipping"
                  type="number"
                  min="0"
                  step="0.01"
                  value={shippingCost}
                  onChange={(e) => setShippingCost(e.target.value)}
                  placeholder="0.00"
                  className="ie-input ie-num"
                />
              </div>

              <div className="ie-field">
                <div className="ie-label-row">
                  <label className="ie-label" htmlFor="ie-adjustments">Adjustments</label>
                  <span className="ie-hint">Can be negative (e.g. discounts)</span>
                </div>
                <input
                  id="ie-adjustments"
                  type="number"
                  step="0.01"
                  value={adjustments}
                  onChange={(e) => setAdjustments(e.target.value)}
                  placeholder="0.00"
                  className="ie-input ie-num"
                />
              </div>

              <div className="ie-field ie-span-2">
                <label className="ie-label" htmlFor="ie-terms-notes">Payment Terms Notes</label>
                <textarea
                  id="ie-terms-notes"
                  name="paymentTermsNotes"
                  rows={1}
                  value={paymentTermsNotes}
                  onChange={(e) => setPaymentTermsNotes(e.target.value)}
                  placeholder="e.g. 2% 10 net 30, consignment terms, special arrangement…"
                  className="ie-input"
                />
              </div>
            </div>
          </div>

          {/* Line items */}
          {headerOnlyMode ? (
            <div className="ie-card ie-items-card">
              <div className="ie-toolbar">
                <h3>Line items</h3>
                <span className="ie-count">{lineItems.length} {lineItems.length === 1 ? "item" : "items"}</span>
              </div>
              <p className="ie-notice">
                Line items are locked for {invoice.status} invoices. Quantities cannot be changed after receiving.
              </p>
              <div className="ie-scroll">
                <div className="ie-table ie-table--locked" role="table" aria-label="Line items" data-testid="edit-locked-line-items">
                  <LineGridHeader locked />
                  <div className="ie-rows" role="rowgroup">
                    {lineItems.map((item) => (
                      <div className="ie-row" role="row" key={item.key}>
                        <div className="ie-cell ie-prod" role="cell">
                          <span className="ie-sku-chip ie-sku-chip--static" title={item.sku || undefined} style={{ fontSize: chipFontSize(item.sku) }}>
                            {item.sku || "—"}
                          </span>
                          <LineProductText
                            name={item.description}
                            variantTitle={item.variantTitle && item.variantTitle !== item.description ? item.variantTitle : null}
                          />
                        </div>
                        <div className="ie-cell" role="cell"><VendorCell name={item.vendor} /></div>
                        <div className="ie-cell ie-cell-text" role="cell">{item.quantity}</div>
                        <div className="ie-cell ie-cell-text" role="cell">{formatCurrency(item.unitCost)}</div>
                        <div className="ie-cell ie-cell-text" role="cell" data-col="line-total">{formatCurrency(lineTotal(item.quantity, item.unitCost))}</div>
                        <div className="ie-cell ie-cell-text" role="cell">
                          {item.retailPrice != null ? formatCurrency(item.retailPrice) : <span style={{ color: "var(--ie-faint)" }}>—</span>}
                        </div>
                        <div className="ie-cell ie-cell-center" role="cell"><MarginPill retail={item.retailPrice} cost={item.unitCost} /></div>
                        <div className="ie-cell" role="cell">
                          <div className="ie-barcode-static">
                            <BarcodeIcon className="w-3.5 h-3.5" />
                            {item.barcode || <span style={{ color: "var(--ie-faint)" }}>—</span>}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  {lineItems.length > 0 && (
                    <LineGridTotals units={totalUnits} subtotal={lineItems.reduce((sum, i) => sum + lineTotal(i.quantity, i.unitCost), 0)} />
                  )}
                </div>
              </div>
            </div>
          ) : (
          <div className="ie-card ie-items-card">
            <div className="ie-toolbar">
              <h3>Line items</h3>
              <span className="ie-count">{lineItems.length} {lineItems.length === 1 ? "item" : "items"}</span>
              {/* Same as before: puts the cursor in the product search under the last line */}
              <button type="button" className="ie-btn ie-btn-primary" onClick={refocusSearch}>
                <Plus size={15} strokeWidth={2.25} aria-hidden="true" /> Add line
              </button>
            </div>

            {/* Line items grid, with the product search directly under the last line */}
            <div className="ie-scroll">
              <div className="ie-table" role="table" aria-label="Line items" data-testid="edit-line-items">
                <LineGridHeader />
                <div className="ie-rows" role="rowgroup">
                  {lineItems.map((item) => (
                    <div className="ie-row" role="row" key={item.key}>
                      <div className="ie-cell ie-prod" role="cell">
                        <SkuEditor
                          variant="chip"
                          sku={item.sku}
                          onChange={(v) => updateItemSku(item.key, v)}
                          variantId={item.variantId}
                          originalSku={item.variantId ? item.shopifySku : ""}
                          pushToShopify={item.pushSkuToShopify}
                          onPushChange={(checked) => updateItemPushSku(item.key, checked)}
                          duplicateOnInvoice={dupSkuLineKeys.has(item.key)}
                          savedSku={item.savedSku}
                        />
                        <LineProductText
                          name={item.description}
                          variantTitle={item.variantTitle && item.variantTitle !== item.description ? item.variantTitle : null}
                        />
                        {item.variantId === null && item.dbId === null && (
                          <div className="ie-prod-badges"><span className="ie-badge-manual">Manual</span></div>
                        )}
                      </div>
                      <div className="ie-cell" role="cell"><VendorCell name={item.vendor} /></div>
                      <div className="ie-cell ie-cell-num" role="cell">
                        <input
                          type="number"
                          min="1"
                          value={item.quantity}
                          onChange={(e) => updateItem(item.key, "quantity", Number(e.target.value))}
                          aria-label="Quantity"
                          className="ie-input ie-num"
                        />
                      </div>
                      <div className="ie-cell ie-cell-num" role="cell">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={item.unitCost}
                          onChange={(e) => updateItem(item.key, "unitCost", Number(e.target.value))}
                          aria-label="Unit cost"
                          className="ie-input ie-num"
                        />
                        {item.inventoryItemId !== null && item.unitCost !== (item.shopifyCost ?? 0) && item.shopifyCost !== null && (
                          <label className="ie-check">
                            <input
                              type="checkbox"
                              checked={item.updateShopifyCost}
                              onChange={() => toggleUpdateShopifyCost(item.key)}
                            />
                            <span>Update Shopify cost</span>
                          </label>
                        )}
                      </div>
                      <div className="ie-cell ie-cell-text" role="cell" data-col="line-total">
                        {formatCurrency(lineTotal(item.quantity, item.unitCost))}
                      </div>
                      <div className="ie-cell ie-retail" role="cell">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={item.retailPrice ?? ""}
                          onChange={(e) => updateItemRetailPrice(item.key, e.target.value ? Number(e.target.value) : null)}
                          placeholder="—"
                          aria-label="Retail price"
                          className="ie-input ie-num"
                        />
                        {item.variantId !== null ? (
                          <button
                            type="button"
                            className="ie-sync"
                            aria-pressed={item.updateShopifyPrice}
                            aria-label="Update Shopify price"
                            title="Update Shopify price"
                            onClick={() => toggleUpdateShopifyPrice(item.key)}
                          >
                            <RefreshCw size={14} strokeWidth={2.25} aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="ie-retail-spacer" aria-hidden="true" />
                        )}
                      </div>
                      <div className="ie-cell ie-cell-center" role="cell"><MarginPill retail={item.retailPrice} cost={item.unitCost} /></div>
                      <div className="ie-cell" role="cell">
                        <div className="ie-barcode">
                          <SimpleBarcodeInput
                            value={item.barcode}
                            onChange={(v) => updateItemBarcode(item.key, v)}
                            placeholder="Scan or type…"
                            inputClassName="ie-input ie-mono"
                          />
                        </div>
                      </div>
                      <div className="ie-cell" role="cell">
                        <button
                          type="button"
                          onClick={() => removeItem(item.key)}
                          aria-label="Remove item"
                          title="Remove item"
                          className="ie-remove"
                        >
                          <X size={15} strokeWidth={2.25} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="ie-search" data-testid="line-search-row">
                  {shopifyVendorNames.length > 0 && (
                    <select
                      value={searchVendorFilter}
                      onChange={(e) => setSearchVendorFilter(e.target.value)}
                      aria-label="Vendor filter"
                      className="ie-input"
                    >
                      <option value="">All vendors</option>
                      {shopifyVendorNames.map((name) => (
                        <option key={name} value={name}>{name}</option>
                      ))}
                    </select>
                  )}
                  <div className="ie-search-box">
                    <Search size={15} className="ie-search-icon" aria-hidden="true" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onFocus={() => searchQuery.length >= 2 && setShowDropdown(true)}
                      onBlur={() => setTimeout(() => { setShowDropdown(false); setSelectedIds(new Set()); }, 150)}
                      ref={searchInputRef}
                      placeholder="Add Shopify product by name or SKU…"
                      aria-label="Add Shopify product by name or SKU"
                      data-testid="edit-search-input"
                      className="ie-input"
                    />
                    {isSearching && <span className="ie-searching">Searching…</span>}
                    {showDropdown && searchQuery.length >= 2 && (
                      <div
                        ref={searchDropdownRef}
                        className="ie-dropdown"
                        onMouseDown={(e) => e.preventDefault()}
                      >
                        <div className="max-h-64 overflow-y-auto">
                          {groupedResults.length === 0 && !isSearching && (
                            <p className="ie-dd-empty">No products found.</p>
                          )}
                          {groupedResults.map((group) => (
                            <div key={group.productId}>
                              {group.variants.map((result) => {
                                const displayName =
                                  result.variantTitle && result.variantTitle !== "Default Title"
                                    ? `${result.productTitle} — ${result.variantTitle}`
                                    : result.productTitle;
                                const isChecked = selectedIds.has(result.variantId);
                                return (
                                  <div
                                    key={result.variantId}
                                    onClick={() => addShopifyItem(result)}
                                    className="ie-dd-item cursor-pointer"
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={() => toggleSelection(result.variantId)}
                                      onClick={(e) => e.stopPropagation()}
                                      aria-label={`Select ${displayName}`}
                                      className="h-4 w-4 shrink-0 cursor-pointer"
                                    />
                                    <div className="flex-1 min-w-0">
                                      <div>
                                        <span className="ie-dd-name">{displayName}</span>
                                        {result.sku && <span className="ie-dd-sku">{result.sku}</span>}
                                      </div>
                                      {result.vendor && <div className="ie-dd-vendor">{result.vendor}</div>}
                                    </div>
                                    <span className={`ie-dd-stock ${result.inventoryQty === 0 ? "is-out" : ""}`}>
                                      {result.inventoryQty !== null ? `${result.inventoryQty} in stock` : ""}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                        {selectedIds.size > 0 && (
                          <div className="ie-dd-foot">
                            <span>{selectedIds.size} selected</span>
                            <button type="button" onClick={addSelected}>Add selected</button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {lineItems.length > 0 && (
                  <LineGridTotals units={totalUnits} subtotal={lineItems.reduce((sum, i) => sum + lineTotal(i.quantity, i.unitCost), 0)} />
                )}
              </div>
            </div>
            {lineItems.length === 0 && (
              <p className="ie-empty">No line items. Use the search above to add products.</p>
            )}
          </div>
          )} {/* end headerOnlyMode ternary */}
        </div>
      </Form>
    </main>
  );
}

// ── Line grid pieces (this screen only; styles in app.css under .ie-page) ──────

// Margin bands for this screen: >= 45% good, 30–44.9% watch, < 30% low
function marginTone(pct: number) {
  return pct >= 45 ? "is-good" : pct >= 30 ? "is-warn" : "is-bad";
}

// Same calculation and rounding as LineMargin; shown as a coloured pill
function MarginPill({ retail, cost }: { retail: number | null | undefined; cost: number | null | undefined }) {
  if (!retail || !cost || !Number.isFinite(retail) || !Number.isFinite(cost)) {
    return <span className="ie-margin is-none">—</span>;
  }
  const pct = ((retail - cost) / retail) * 100;
  return (
    <span className={`ie-margin ${marginTone(pct)}`} title={`${pct.toFixed(1)}%`}>
      {Math.abs(pct) >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%
    </span>
  );
}

// Read-only chip text: same size steps as the editable chip
function chipFontSize(sku: string | null | undefined) {
  const len = (sku ?? "").length;
  return len <= 6 ? 11.5 : len === 7 ? 11 : 10.5;
}

// Product name and variant: always wrap, never truncate
function LineProductText({ name, variantTitle }: { name: string; variantTitle?: string | null }) {
  return (
    <div className="ie-prod-text">
      <div className="ie-prod-name">{name}</div>
      {variantTitle && <span className="ie-variant">{variantTitle}</span>}
    </div>
  );
}

function VendorCell({ name }: { name: string | null }) {
  const label = name?.trim() || "";
  return (
    <div className={`ie-vendor${label ? "" : " ie-vendor--none"}`}>
      <span className="ie-avatar" aria-hidden="true">{label ? label[0] : "?"}</span>
      <span className="ie-vendor-name">{label || "—"}</span>
    </div>
  );
}

function LineGridHeader({ locked = false }: { locked?: boolean }) {
  return (
    <div className="ie-head" role="row">
      <div className="ie-head-prod" role="columnheader"><span>SKU</span><span>Product</span></div>
      <div role="columnheader">Vendor</div>
      <div className="ie-r" role="columnheader">Qty</div>
      <div className="ie-r" role="columnheader">Unit cost</div>
      <div className="ie-r" role="columnheader">Total</div>
      <div className={`ie-r${locked ? "" : " ie-head-retail"}`} role="columnheader">Retail</div>
      <div className="ie-c" role="columnheader">Margin</div>
      <div role="columnheader">Barcode</div>
      {!locked && <div role="columnheader" aria-label="Remove" />}
    </div>
  );
}

// Totals row: total qty under Qty, subtotal under Total
function LineGridTotals({ units, subtotal }: { units: number; subtotal: number }) {
  return (
    <div className="ie-foot" role="row" data-testid="line-totals-row">
      <div className="ie-foot-label" role="cell">Totals</div>
      <div className="ie-cell-text" role="cell" style={{ gridColumn: 3 }}>{units}</div>
      <div className="ie-cell-text" role="cell" style={{ gridColumn: 5 }}>{formatCurrency(subtotal)}</div>
    </div>
  );
}
