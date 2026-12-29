import { redirect, data } from "react-router";
import { Link, Form, useNavigation, useFetcher } from "react-router";
import { useState, useEffect, useRef } from "react";
import type { Route } from "./+types/invoices.$id.edit";
import { getDb } from "../db.server";
import { requireUserId } from "../session.server";
import type { ProductSearchResult } from "../services/shopify.server";
import { logFailure } from "../services/failure-log.server";
import { createDraftProduct, createDraftProductWithVariants, updateInventoryItemCost, updateVariantPrice } from "../services/shopify.server";
import type { DraftProductVariantInput } from "../services/shopify.server";
import { findSkuConflict } from "../services/invoice-shopify-sync.server";
import { SkuEditor, duplicateSkuLineKeys } from "../components/SkuEditor";
import { SimpleBarcodeInput } from "../components/SimpleBarcodeInput";
import {
  LINE_COL_WIDTH, LineItemTableFrame, LineMargin, LineProductName, lineCell, lineCheckBox, lineCheckLabel, lineCheckText,
  lineFooterCell, lineFooterFirst, lineFooterLast, lineMarginCell, lineNumInput, lineTextInput, lineValueCell,
} from "../components/LineItemTableParts";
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
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Invoice Date</label>
        <input
          name="invoiceDate"
          type="date"
          value={invoiceDate}
          onChange={(e) => setInvoiceDate(e.target.value)}
          className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
        />
      </div>
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Payment Terms</label>
        <select
          name="paymentTerms"
          value={paymentTerms}
          onChange={(e) => setPaymentTerms(e.target.value)}
          className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
        >
          <option value="">— None —</option>
          <option value="NET30">Net 30</option>
          <option value="NET60">Net 60</option>
          <option value="NET90">Net 90</option>
          <option value="DUE_ON_RECEIPT">Due on Receipt</option>
          <option value="CUSTOM">Custom</option>
        </select>
      </div>
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Due Date</label>
        <input
          name="dueDate"
          type="date"
          value={dueDate}
          onChange={(e) => { if (!isAutoDate) setDueDate(e.target.value); }}
          readOnly={isAutoDate}
          className={`w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 ${
            isAutoDate
              ? "bg-gray-50 dark:bg-gray-700 text-gray-500 dark:text-gray-400 cursor-default border-gray-200 dark:border-gray-600"
              : "border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
          }`}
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
  const showBreakdown = shippingVal !== 0 || adjustmentsVal !== 0;

  return (
    <main className="p-6 xl:p-8 max-w-6xl mx-auto">
      <div className="flex items-center gap-3 mb-6">
        <Link
          to={`/invoices/${invoice.id}`}
          className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100 transition-colors"
        >
          ← {invoice.invoiceNumber}
        </Link>
        <span className="text-gray-300 dark:text-gray-600">/</span>
        <h2 className="text-xl font-semibold text-gray-800 dark:text-gray-100">{headerOnlyMode ? "Edit Invoice Details" : "Edit Invoice"}</h2>
      </div>

      <Form method="post" className="space-y-6">
        <input type="hidden" name="intent" value="updateInvoice" />
        <input type="hidden" name="headerOnlyMode" value={headerOnlyMode ? "true" : "false"} />
        <input type="hidden" name="lineItems" value={JSON.stringify(lineItems)} />
        <input type="hidden" name="shippingCost" value={shippingCost} />
        <input type="hidden" name="adjustments" value={adjustments} />

        {/* Header fields */}
        <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-6">
          <input type="hidden" name="supplierId" value={selectedSupplierId} />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
            {suppliers.length > 0 && (
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Supplier</label>
                <select
                  value={selectedSupplierId}
                  onChange={(e) => {
                    setSelectedSupplierId(e.target.value);
                    setSelectedVendorId("");
                  }}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                >
                  <option value="">— None —</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={String(s.id)}>{s.name}</option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Vendor <span className="text-red-500">*</span>
              </label>
              <select
                name="vendorId"
                value={selectedVendorId}
                onChange={(e) => setSelectedVendorId(e.target.value)}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
              >
                <option value="" disabled>Select a vendor…</option>
                {filteredVendors.map((v) => (
                  <option key={v.id} value={String(v.id)}>{v.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Invoice Number <span className="text-red-500">*</span>
              </label>
              <input
                name="invoiceNumber"
                type="text"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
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

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Shipping Cost</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={shippingCost}
                onChange={(e) => setShippingCost(e.target.value)}
                placeholder="0.00"
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm text-right focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Adjustments</label>
              <input
                type="number"
                step="0.01"
                value={adjustments}
                onChange={(e) => setAdjustments(e.target.value)}
                placeholder="0.00"
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm text-right focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
              />
              <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">Can be negative (e.g. discounts)</p>
            </div>
          </div>
          <div className="mt-4">
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Payment Terms Notes</label>
            <textarea
              name="paymentTermsNotes"
              rows={2}
              value={paymentTermsNotes}
              onChange={(e) => setPaymentTermsNotes(e.target.value)}
              placeholder="e.g. 2% 10 net 30, consignment terms, special arrangement…"
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
            />
          </div>
        </div>

        {/* Line items */}
        {headerOnlyMode ? (
          <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-4 xl:p-6">
            <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200 mb-2">Line Items</h3>
            <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-700 rounded px-3 py-2 mb-4">
              Line items are locked for {invoice.status} invoices. Quantities cannot be changed after receiving.
            </p>
            <LineItemTableFrame
              testId="edit-locked-line-items"
              minWidthClass="min-w-[720px]"
              columns={[
                { key: "product", label: "Product / SKU" },
                { key: "qty", label: "Qty", align: "right", width: LINE_COL_WIDTH.qty },
                { key: "unitCost", label: "Unit Cost", align: "right", width: LINE_COL_WIDTH.unitCost },
                { key: "lineTotal", label: "Line Total", align: "right", width: LINE_COL_WIDTH.lineTotal },
                { key: "retail", label: "Retail Price", align: "right", width: LINE_COL_WIDTH.retail },
                { key: "margin", label: "Margin", align: "right", width: LINE_COL_WIDTH.margin },
                { key: "barcode", label: "Barcode", width: LINE_COL_WIDTH.barcode },
              ]}
              hasRows={lineItems.length > 0}
              rows={lineItems.map((item) => (
                <tr key={item.key}>
                  <td className="px-2 py-2 align-top min-w-0">
                    <LineProductName
                      name={item.description}
                      variantTitle={item.variantTitle && item.variantTitle !== item.description ? item.variantTitle : null}
                    />
                    <div className="mt-0.5 font-mono text-xs text-gray-500 dark:text-gray-400 truncate" title={item.sku || undefined}>{item.sku || "—"}</div>
                  </td>
                  <td className="px-2 py-2 align-top text-right tabular-nums text-gray-800 dark:text-gray-200">{item.quantity}</td>
                  <td className="px-2 py-2 align-top text-right tabular-nums whitespace-nowrap text-gray-800 dark:text-gray-200">{formatCurrency(item.unitCost)}</td>
                  <td className="px-2 py-2 align-top text-right tabular-nums whitespace-nowrap text-gray-800 dark:text-gray-200" data-col="line-total">
                    {formatCurrency(lineTotal(item.quantity, item.unitCost))}
                  </td>
                  <td className="px-2 py-2 align-top text-right tabular-nums whitespace-nowrap text-gray-800 dark:text-gray-200">
                    {item.retailPrice != null ? formatCurrency(item.retailPrice) : <span className="text-gray-400 dark:text-gray-500">—</span>}
                  </td>
                  <td className="px-1 py-2 align-top text-right text-sm whitespace-nowrap"><LineMargin retail={item.retailPrice} cost={item.unitCost} /></td>
                  <td className="px-2 py-2 align-top font-mono text-xs text-gray-600 dark:text-gray-300 truncate" title={item.barcode || undefined}>{item.barcode || <span className="text-gray-400 dark:text-gray-500">—</span>}</td>
                </tr>
              ))}
              footer={
                <>
                  <td className={`${lineFooterCell} ${lineFooterFirst} text-gray-500 dark:text-gray-400`}>Totals</td>
                  <td className={`${lineFooterCell} text-right tabular-nums text-gray-800 dark:text-gray-100`}>
                    {lineItems.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0)}
                  </td>
                  <td />
                  <td className={`${lineFooterCell} text-right tabular-nums whitespace-nowrap text-gray-800 dark:text-gray-100`}>
                    {formatCurrency(lineItems.reduce((sum, i) => sum + lineTotal(i.quantity, i.unitCost), 0))}
                  </td>
                  <td colSpan={3} className={lineFooterLast} />
                </>
              }
            />
          </div>
        ) : (
        <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-4 xl:p-6">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200 mb-4">Line Items</h3>

          {/* Line items table, with the product search as its last row (directly under the last line) */}
          <LineItemTableFrame
            testId="edit-line-items"
            columns={[
              { key: "product", label: "Product / SKU" },
              // Vendor/Barcode a bit narrower than shared below xl so Product keeps room at 1024–1279px
              { key: "vendor", label: "Vendor", width: "w-[76px] xl:w-[120px]" },
              { key: "qty", label: "Qty", align: "right", width: LINE_COL_WIDTH.qty },
              { key: "unitCost", label: "Unit Cost", align: "right", width: LINE_COL_WIDTH.unitCost },
              { key: "lineTotal", label: "Line Total", align: "right", width: LINE_COL_WIDTH.lineTotal },
              // A little wider than the shared width: this column also holds the price checkbox
              { key: "retail", label: "Retail Price", align: "right", width: "w-[96px] xl:w-[104px]" },
              { key: "margin", label: "Margin", align: "right", width: LINE_COL_WIDTH.margin },
              { key: "barcode", label: "Barcode", width: "w-[112px] xl:w-[160px]" },
              { key: "remove", label: "", width: LINE_COL_WIDTH.remove },
            ]}
            hasRows={lineItems.length > 0}
            rows={lineItems.map((item) => (
              <tr key={item.key}>
                <td className={`${lineCell} min-w-0`}>
                  <LineProductName
                    name={item.description}
                    variantTitle={item.variantTitle && item.variantTitle !== item.description ? item.variantTitle : null}
                  />
                  <SkuEditor
                    sku={item.sku}
                    onChange={(v) => updateItemSku(item.key, v)}
                    variantId={item.variantId}
                    originalSku={item.variantId ? item.shopifySku : ""}
                    pushToShopify={item.pushSkuToShopify}
                    onPushChange={(checked) => updateItemPushSku(item.key, checked)}
                    duplicateOnInvoice={dupSkuLineKeys.has(item.key)}
                    savedSku={item.savedSku}
                  />
                  {item.variantId === null && item.dbId === null && (
                    <span className="mt-0.5 inline-block text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-700 rounded px-1 py-0.5">
                      Manual
                    </span>
                  )}
                </td>
                <td className={`${lineValueCell} text-xs text-gray-500 dark:text-gray-400 truncate`} title={item.vendor ?? undefined}>
                  {item.vendor ?? "—"}
                </td>
                <td className={lineCell}>
                  <input
                    type="number"
                    min="1"
                    value={item.quantity}
                    onChange={(e) => updateItem(item.key, "quantity", Number(e.target.value))}
                    aria-label="Quantity"
                    className={lineNumInput}
                  />
                </td>
                <td className={lineCell}>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={item.unitCost}
                    onChange={(e) => updateItem(item.key, "unitCost", Number(e.target.value))}
                    aria-label="Unit cost"
                    className={lineNumInput}
                  />
                  {item.inventoryItemId !== null && item.unitCost !== (item.shopifyCost ?? 0) && item.shopifyCost !== null && (
                    <label className={lineCheckLabel}>
                      <input
                        type="checkbox"
                        checked={item.updateShopifyCost}
                        onChange={() => toggleUpdateShopifyCost(item.key)}
                        className={lineCheckBox}
                      />
                      <span className={lineCheckText}>Update Shopify cost</span>
                    </label>
                  )}
                </td>
                <td className={`${lineValueCell} text-right tabular-nums whitespace-nowrap text-gray-700 dark:text-gray-300`} data-col="line-total">
                  {formatCurrency(lineTotal(item.quantity, item.unitCost))}
                </td>
                <td className={lineCell}>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={item.retailPrice ?? ""}
                    onChange={(e) => updateItemRetailPrice(item.key, e.target.value ? Number(e.target.value) : null)}
                    placeholder="—"
                    aria-label="Retail price"
                    className={lineNumInput}
                  />
                  {item.variantId !== null && (
                    <label className={lineCheckLabel} title="Also update the retail price in Shopify">
                      <input
                        type="checkbox"
                        checked={item.updateShopifyPrice}
                        onChange={() => toggleUpdateShopifyPrice(item.key)}
                        className={lineCheckBox}
                      />
                      <span className={lineCheckText}>Update Shopify</span>
                    </label>
                  )}
                </td>
                <td className={lineMarginCell}><LineMargin retail={item.retailPrice} cost={item.unitCost} /></td>
                <td className={lineCell}>
                  <SimpleBarcodeInput
                    value={item.barcode}
                    onChange={(v) => updateItemBarcode(item.key, v)}
                    placeholder="Scan or type…"
                    inputClassName={lineTextInput}
                  />
                </td>
                <td className={`${lineCell} pt-2.5 text-center`}>
                  <button
                    type="button"
                    onClick={() => removeItem(item.key)}
                    aria-label="Remove item"
                    className="text-gray-400 hover:text-red-500 transition-colors text-lg leading-none"
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
            searchRow={
              <div className="flex flex-wrap items-center gap-2">
                {shopifyVendorNames.length > 0 && (
                  <select
                    value={searchVendorFilter}
                    onChange={(e) => setSearchVendorFilter(e.target.value)}
                    aria-label="Vendor filter"
                    className="w-44 shrink-0 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-200"
                  >
                    <option value="">All vendors</option>
                    {shopifyVendorNames.map((name) => (
                      <option key={name} value={name}>{name}</option>
                    ))}
                  </select>
                )}
                <div className="relative flex-1 min-w-[220px]">
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onFocus={() => searchQuery.length >= 2 && setShowDropdown(true)}
                    onBlur={() => setTimeout(() => { setShowDropdown(false); setSelectedIds(new Set()); }, 150)}
                    ref={searchInputRef}
                    placeholder="Add Shopify product by name or SKU…"
                    data-testid="edit-search-input"
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                  />
                  {isSearching && (
                    <span className="absolute right-3 top-2 text-xs text-gray-400">Searching…</span>
                  )}
                  {showDropdown && searchQuery.length >= 2 && (
                    <div
                      ref={searchDropdownRef}
                      className="absolute z-10 mt-1 w-full bg-white dark:bg-gray-900 rounded-lg border border-gray-200 dark:border-gray-700 shadow-lg overflow-hidden"
                      onMouseDown={(e) => e.preventDefault()}
                    >
                      <div className="max-h-64 overflow-y-auto">
                        {groupedResults.length === 0 && !isSearching && (
                          <p className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">No products found.</p>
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
                                  className="flex items-center gap-3 px-4 py-2.5 hover:bg-gray-50 dark:hover:bg-gray-800 cursor-pointer border-b border-gray-100 dark:border-gray-700 transition-colors"
                                >
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() => toggleSelection(result.variantId)}
                                    onClick={(e) => e.stopPropagation()}
                                    className="h-4 w-4 rounded border-gray-300 dark:border-gray-600 text-indigo-600 focus:ring-indigo-500 shrink-0 cursor-pointer"
                                  />
                                  <div className="flex-1 min-w-0">
                                    <div>
                                      <span className="text-sm font-medium text-gray-800 dark:text-gray-100">{displayName}</span>
                                      {result.sku && (
                                        <span className="ml-2 text-gray-400 dark:text-gray-500 font-mono text-xs">{result.sku}</span>
                                      )}
                                    </div>
                                    {result.vendor && (
                                      <div className="text-xs text-gray-400 dark:text-gray-500 truncate">{result.vendor}</div>
                                    )}
                                  </div>
                                  <span className={`text-xs shrink-0 tabular-nums ${result.inventoryQty === 0 ? "text-red-500" : "text-gray-400 dark:text-gray-500"}`}>
                                    {result.inventoryQty !== null ? `${result.inventoryQty} in stock` : ""}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                      {selectedIds.size > 0 && (
                        <div className="border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-4 py-2.5 flex items-center justify-between">
                          <span className="text-xs text-gray-500 dark:text-gray-400">{selectedIds.size} selected</span>
                          <button
                            type="button"
                            onClick={addSelected}
                            className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 transition-colors"
                          >
                            Add selected
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            }
            footer={
              <>
                <td className={`${lineFooterCell} ${lineFooterFirst} text-gray-500 dark:text-gray-400`} colSpan={2}>Totals</td>
                <td className={`${lineFooterCell} text-right tabular-nums text-gray-800 dark:text-gray-100`}>
                  {lineItems.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0)}
                </td>
                <td />
                <td className={`${lineFooterCell} text-right tabular-nums whitespace-nowrap text-gray-800 dark:text-gray-100`}>
                  {formatCurrency(lineItems.reduce((sum, i) => sum + lineTotal(i.quantity, i.unitCost), 0))}
                </td>
                <td colSpan={4} className={lineFooterLast} />
              </>
            }
          />
          {lineItems.length === 0 && (
            <p className="mt-2 text-sm text-gray-400 dark:text-gray-500 italic">No line items. Use the search above to add products.</p>
          )}
        </div>
        )} {/* end headerOnlyMode ternary */}

        {/* Submit */}
        <div className="flex items-start justify-between gap-4">
          <div className="flex gap-3">
            <button
              type="submit"
              disabled={isSubmitting || (!headerOnlyMode && lineItems.length === 0)}
              className="bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-300 dark:disabled:bg-gray-700 disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg px-5 py-2.5 transition-colors"
            >
              {isSubmitting ? "Saving…" : "Save Changes"}
            </button>
            <Link
              to={`/invoices/${invoice.id}`}
              className="text-sm font-medium text-gray-600 dark:text-gray-300 hover:text-gray-800 dark:hover:text-gray-100 rounded-lg px-5 py-2.5 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
            >
              Cancel
            </Link>
          </div>
          {lineItems.length > 0 && (
            <div className="text-sm text-right space-y-0.5">
              {showBreakdown && (
                <>
                  <div className="text-gray-500 dark:text-gray-400">
                    Subtotal: <span className="font-mono tabular-nums">${subtotal.toFixed(2)}</span>
                  </div>
                  {shippingVal !== 0 && (
                    <div className="text-gray-500 dark:text-gray-400">
                      Shipping: <span className="font-mono tabular-nums">+${shippingVal.toFixed(2)}</span>
                    </div>
                  )}
                  {adjustmentsVal !== 0 && (
                    <div className="text-gray-500 dark:text-gray-400">
                      Adjustments: <span className="font-mono tabular-nums">{adjustmentsVal >= 0 ? "+" : ""}${adjustmentsVal.toFixed(2)}</span>
                    </div>
                  )}
                </>
              )}
              <div className="font-semibold text-gray-800 dark:text-gray-100">
                Total: <span className="font-mono tabular-nums">${grandTotal.toFixed(2)}</span>
              </div>
            </div>
          )}
        </div>
      </Form>
    </main>
  );
}
