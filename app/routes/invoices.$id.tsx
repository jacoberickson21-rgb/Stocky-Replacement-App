import { Link, Form, redirect, data, useFetcher, useSearchParams, useRevalidator } from "react-router";
import { useState, useEffect, useRef } from "react";
import type { Route } from "./+types/invoices.$id";
import { getDb } from "../db.server";
import { requireUserId } from "../session.server";
import { logFailure } from "../services/failure-log.server";
import {
  resolveInventoryItemId,
  findSkuConflict,
  describeSkuConflict,
  pushLineSku,
  pushPendingSkus,
} from "../services/invoice-shopify-sync.server";
import {
  updateInventoryLevel,
  updateInventoryItemCost,
  getLocationId,
  updateVariantBarcode,
  createDraftProduct,
  getProductIdFromVariant,
  updateVariantPrice,
  lookupProduct,
  getInventoryItemIdFromVariant,
  batchUpdateInventory,
  mapWithConcurrency,
  productVariantsBulkCreate,
  stagedUploadCreate,
  createProductMedia,
  assignVariantImage,
} from "../services/shopify.server";
import type { ProductSearchResult, BatchInventoryChange } from "../services/shopify.server";
import type { InvoiceStatus } from "@prisma/client";

export async function loader({ request, params }: Route.LoaderArgs) {
  await requireUserId(request);
  const id = Number(params.id);
  const invoice = await getDb().invoice.findUnique({
    where: { id },
    include: { vendor: true, supplier: true, lineItems: true },
  });
  if (!invoice) throw new Response("Not Found", { status: 404 });

  const linkedVariantIds = [...new Set(
    invoice.lineItems.map((item) => item.shopifyVariantId).filter((v): v is string => !!v)
  )];
  const variantTitleByVariantId = new Map<string, string>();
  const shopifySkuByVariantId = new Map<string, string>();
  if (linkedVariantIds.length > 0) {
    const cacheRows = await getDb().productCache.findMany({
      where: { variantId: { in: linkedVariantIds } },
      select: { variantId: true, variantTitle: true, sku: true },
    });
    for (const row of cacheRows) {
      if (row.variantTitle) variantTitleByVariantId.set(row.variantId, row.variantTitle);
      shopifySkuByVariantId.set(row.variantId, row.sku ?? "");
    }
  }

  // Latest unresolved SKU_SYNC failure per flagged line (label ends with "line:<id>]")
  const skuPushErrorByLineId = new Map<number, string>();
  const flaggedLines = invoice.lineItems.filter((i) => i.pushSkuToShopify);
  if (flaggedLines.length > 0) {
    const failures = await getDb().failureLog.findMany({
      where: {
        operation: "SKU_SYNC",
        resolvedAt: null,
        OR: flaggedLines.map((l) => ({ itemLabel: { endsWith: `[invoice:${invoice.id} line:${l.id}]` } })),
      },
      orderBy: { occurredAt: "desc" },
      select: { itemLabel: true, errorMessage: true },
    });
    for (const f of failures) {
      const m = f.itemLabel.match(/line:(\d+)\]$/);
      const lid = m ? Number(m[1]) : NaN;
      if (Number.isFinite(lid) && !skuPushErrorByLineId.has(lid)) skuPushErrorByLineId.set(lid, f.errorMessage);
    }
  }

  return {
    invoice: {
      ...invoice,
      total: Number(invoice.total),
      shippingCost: invoice.shippingCost !== null ? Number(invoice.shippingCost) : null,
      adjustments: invoice.adjustments !== null ? Number(invoice.adjustments) : null,
      invoiceDate: invoice.invoiceDate ? invoice.invoiceDate.toISOString() : null,
      dueDate: invoice.dueDate ? invoice.dueDate.toISOString() : null,
      paymentTerms: invoice.paymentTerms ?? null,
      paymentTermsNotes: invoice.paymentTermsNotes ?? null,
      shopifySyncStartedAt: invoice.shopifySyncStartedAt ? invoice.shopifySyncStartedAt.toISOString() : null,
      shopifySyncEndedAt: invoice.shopifySyncEndedAt ? invoice.shopifySyncEndedAt.toISOString() : null,
      lineItems: invoice.lineItems.map((item) => ({
        ...item,
        unitCost: Number(item.unitCost),
        retailPrice: item.retailPrice !== null ? Number(item.retailPrice) : null,
        shopifyVariantTitle: item.shopifyVariantId ? variantTitleByVariantId.get(item.shopifyVariantId) ?? null : null,
        shopifySku: item.shopifyVariantId ? shopifySkuByVariantId.get(item.shopifyVariantId) ?? null : null,
        skuPushError: item.pushSkuToShopify ? skuPushErrorByLineId.get(item.id) ?? null : null,
      })),
    },
  };
}

export async function action({ request, params }: Route.ActionArgs) {
  const userId = await requireUserId(request);
  const id = Number(params.id);
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "markPaid") {
    const db = getDb();
    const invoice = await db.invoice.findUnique({ where: { id } });
    if (!invoice || invoice.status !== "RECEIVED") {
      throw new Response("Conflict", { status: 409 });
    }
    await db.$transaction([
      db.invoice.update({ where: { id }, data: { status: "PAID" } }),
      db.auditLog.create({
        data: {
          userId,
          action: "INVOICE_MARKED_PAID",
          details: `Invoice #${invoice.invoiceNumber} marked as paid`,
        },
      }),
    ]);
    return redirect(`/invoices/${id}`);
  }

  if (intent === "deleteInvoice") {
    const db = getDb();
    const invoice = await db.invoice.findUnique({ where: { id } });
    if (!invoice) throw new Response("Not Found", { status: 404 });
    await db.$transaction([
      db.invoice.delete({ where: { id } }),
      db.auditLog.create({
        data: {
          userId,
          action: "INVOICE_DELETED",
          details: `Invoice #${invoice.invoiceNumber} deleted`,
          vendorId: invoice.vendorId,
        },
      }),
    ]);
    return redirect("/invoices");
  }

  if (intent === "updateLineSku") {
    const db = getDb();
    const lineItemId = Number(formData.get("lineItemId"));
    const sku = String(formData.get("sku") ?? "").trim();
    const pushRequested = formData.get("pushToShopify") === "true";

    const lineItem = await db.invoiceLineItem.findUnique({
      where: { id: lineItemId },
      select: { sku: true, shopifyVariantId: true, inventorySynced: true, invoiceId: true, invoice: { select: { status: true } } },
    });
    if (!lineItem || lineItem.invoiceId !== id) {
      return { success: false, intent: "updateLineSku" as const, lineItemId, sku, error: "Line item not found" };
    }
    if (lineItem.shopifyVariantId && !sku && (lineItem.sku ?? "").trim()) {
      return { success: false, intent: "updateLineSku" as const, lineItemId, sku, error: "SKU can't be blank on a linked line" };
    }

    // Server-side conflict check before honouring the opt-in
    let pushError: string | null = null;
    let wantPush = pushRequested && !!lineItem.shopifyVariantId && !!sku;
    if (wantPush) {
      const conflict = await findSkuConflict({ sku, variantId: lineItem.shopifyVariantId, invoiceId: id, lineItemId });
      if (conflict) {
        pushError = `${describeSkuConflict(sku, conflict)} — not pushed to Shopify`;
        wantPush = false;
      }
    }

    // Only the SKU and the opt-in flag change — the Shopify link (variant/inventory item) is untouched
    await db.invoiceLineItem.update({
      where: { id: lineItemId },
      data: { sku: sku || null, pushSkuToShopify: wantPush },
    });

    // Already received and inventory synced → push now; otherwise the post-receive sync will
    let pushed = false;
    const received = lineItem.invoice.status === "RECEIVED" || lineItem.invoice.status === "PAID";
    if (wantPush && received && lineItem.inventorySynced) {
      const outcome = await pushLineSku(lineItemId);
      if (outcome.ok) pushed = true;
      else pushError = outcome.error;
    }

    return { success: true, intent: "updateLineSku" as const, lineItemId, sku, pushed, pending: wantPush && !pushed, pushError };
  }

  if (intent === "updateBarcode") {
    const db = getDb();
    const lineItemId = Number(formData.get("lineItemId"));
    const barcode = String(formData.get("barcode") ?? "").trim();

    const lineItem = await db.invoiceLineItem.findUnique({
      where: { id: lineItemId },
      select: { shopifyVariantId: true, sku: true },
    });

    await db.invoiceLineItem.update({
      where: { id: lineItemId },
      data: { barcode: barcode || null },
    });

    if (lineItem?.shopifyVariantId && barcode) {
      const cached = await db.productCache.findUnique({
        where: { variantId: lineItem.shopifyVariantId },
        select: { productId: true },
      });
      let productId = cached?.productId ?? null;
      if (!productId) {
        try {
          productId = await getProductIdFromVariant(lineItem.shopifyVariantId);
        } catch { /* ignore */ }
      }
      if (productId) {
        try {
          await updateVariantBarcode(productId, lineItem.shopifyVariantId, barcode);
        } catch (err) {
          await logFailure(
            "shopify:set-barcode",
            lineItem.sku || `lineItem:${lineItemId}`,
            `Barcode sync failed for variant ${lineItem.shopifyVariantId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    return { success: true, intent: "updateBarcode" as const, lineItemId, barcode };
  }

  if (intent === "updateRetailPrice") {
    const lineItemId = Number(formData.get("lineItemId"));
    const rpRaw = formData.get("retailPrice");
    const retailPrice = rpRaw ? parseFloat(String(rpRaw)) : null;
    const validPrice = retailPrice && !isNaN(retailPrice) && retailPrice > 0 ? retailPrice : null;

    const lineItem = await getDb().invoiceLineItem.update({
      where: { id: lineItemId },
      data: { retailPrice: validPrice },
      select: { shopifyVariantId: true, sku: true },
    });

    const updateShopify = formData.get("updateShopify") === "true";
    let shopifyUpdated = false;
    let shopifyError: string | null = null;

    if (updateShopify && validPrice && lineItem.shopifyVariantId) {
      const db = getDb();
      const cached = await db.productCache.findUnique({
        where: { variantId: lineItem.shopifyVariantId },
        select: { productId: true },
      });
      let productId = cached?.productId ?? null;
      if (!productId) {
        try {
          productId = await getProductIdFromVariant(lineItem.shopifyVariantId);
        } catch { /* ignore */ }
      }
      if (productId) {
        try {
          await updateVariantPrice(productId, lineItem.shopifyVariantId, validPrice.toFixed(2), null);
          shopifyUpdated = true;
        } catch (err) {
          shopifyError = err instanceof Error ? err.message : String(err);
          await logFailure(
            "shopify:set-price",
            lineItem.sku || `lineItem:${lineItemId}`,
            `Price sync failed for variant ${lineItem.shopifyVariantId}: ${shopifyError}`
          );
        }
      } else {
        shopifyError = "Could not find Shopify product ID";
      }
    }

    return { success: true, intent: "updateRetailPrice" as const, lineItemId, retailPrice: validPrice, shopifyUpdated, shopifyError };
  }

  if (intent === "skipItem") {
    const lineItemId = Number(formData.get("lineItemId"));
    await getDb().invoiceLineItem.update({ where: { id: lineItemId }, data: { skipped: true } });
    return { ok: true, intent: "skipItem" as const, lineItemId };
  }

  if (intent === "createSkeletonProduct") {
    const lineItemId = Number(formData.get("lineItemId"));
    const db = getDb();

    const lineItem = await db.invoiceLineItem.findUnique({
      where: { id: lineItemId },
      select: { sku: true, description: true, unitCost: true, retailPrice: true, invoiceId: true },
    });
    if (!lineItem) return { ok: false, intent: "createSkeletonProduct" as const, lineItemId, error: "Line item not found" };

    const inv = await db.invoice.findUnique({
      where: { id: lineItem.invoiceId },
      select: { vendor: { select: { name: true } } },
    });

    try {
      const product = await createDraftProduct({
        title: lineItem.description,
        sku: lineItem.sku || undefined,
        vendor: inv?.vendor?.name ?? "",
        costPrice: Number(lineItem.unitCost),
        retailPrice: lineItem.retailPrice ? Number(lineItem.retailPrice) : undefined,
      });
      const variant = product.variants[0];
      if (variant) {
        await db.invoiceLineItem.update({
          where: { id: lineItemId },
          data: {
            shopifyVariantId: variant.id,
            shopifyInventoryItemId: variant.inventoryItemId,
            shopifyProductTitle: product.title,
          },
        });
      }
      return { ok: true, intent: "createSkeletonProduct" as const, lineItemId };
    } catch (err) {
      await logFailure(
        "shopify:create-product",
        lineItem.sku || lineItem.description,
        `Skeleton creation failed from invoice detail: ${err instanceof Error ? err.message : String(err)}`
      );
      return { ok: false, intent: "createSkeletonProduct" as const, lineItemId, error: "Product creation failed — check the failure log" };
    }
  }

  if (intent === "addVariantToExistingProduct") {
    const lineItemId = Number(formData.get("lineItemId"));
    const productId = String(formData.get("productId") ?? "").trim();
    const productTitle = String(formData.get("productTitle") ?? "").trim();
    const sku = String(formData.get("sku") ?? "").trim();
    const barcode = String(formData.get("barcode") ?? "").trim();
    const costRaw = String(formData.get("cost") ?? "").trim();
    const priceRaw = String(formData.get("price") ?? "").trim();
    const optionValuesRaw = String(formData.get("optionValues") ?? "[]");
    const imageFile = formData.get("image");

    let optionValues: { optionName: string; name: string }[] = [];
    try {
      const parsed = JSON.parse(optionValuesRaw);
      if (Array.isArray(parsed)) optionValues = parsed;
    } catch { /* ignore */ }

    if (!productId) {
      return { ok: false, intent: "addVariantToExistingProduct" as const, lineItemId, error: "No product selected" };
    }
    if (!priceRaw || isNaN(parseFloat(priceRaw))) {
      return { ok: false, intent: "addVariantToExistingProduct" as const, lineItemId, error: "MSRP is required" };
    }

    const db = getDb();
    const lineItem = await db.invoiceLineItem.findUnique({
      where: { id: lineItemId },
      select: { sku: true, description: true },
    });
    if (!lineItem) {
      return { ok: false, intent: "addVariantToExistingProduct" as const, lineItemId, error: "Line item not found" };
    }
    const itemLabel = sku || lineItem.sku || lineItem.description;

    try {
      const created = await productVariantsBulkCreate(productId, [
        { optionValues, price: parseFloat(priceRaw).toFixed(2), sku, barcode },
      ]);
      const newVariant = created[0];
      if (!newVariant) throw new Error("No variant returned from Shopify.");

      const cost = costRaw && !isNaN(parseFloat(costRaw)) ? parseFloat(costRaw) : null;
      if (cost !== null) {
        try {
          await updateInventoryItemCost(newVariant.inventoryItemId, cost);
        } catch (err) {
          await logFailure("shopify:set-cost", itemLabel, `Cost sync failed for new variant ${newVariant.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (imageFile instanceof File && imageFile.size > 0) {
        try {
          const staged = await stagedUploadCreate(imageFile.name, imageFile.type, imageFile.size);
          const uploadForm = new FormData();
          for (const p of staged.parameters) uploadForm.append(p.name, p.value);
          uploadForm.append("file", imageFile);
          const uploadResp = await fetch(staged.url, { method: "POST", body: uploadForm });
          if (!uploadResp.ok) throw new Error(`Staged upload failed: ${uploadResp.status}`);
          const stagedPath = staged.parameters.find((p) => p.name === "key")?.value ?? imageFile.name;
          const media = await createProductMedia(productId, stagedPath, imageFile.name);
          if (media) {
            await assignVariantImage(newVariant.id, media.id);
          }
        } catch (err) {
          await logFailure("shopify:attach-image", itemLabel, `Image upload failed for new variant ${newVariant.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      await db.invoiceLineItem.update({
        where: { id: lineItemId },
        data: {
          shopifyVariantId: newVariant.id,
          shopifyInventoryItemId: newVariant.inventoryItemId,
          shopifyProductTitle: productTitle || newVariant.title,
          retailPrice: parseFloat(priceRaw),
          ...(barcode ? { barcode } : {}),
          ...(sku ? { sku } : {}),
        },
      });

      return { ok: true, intent: "addVariantToExistingProduct" as const, lineItemId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await logFailure("shopify:add-variant", itemLabel, `Add variant to existing product failed: ${msg}`);
      return { ok: false, intent: "addVariantToExistingProduct" as const, lineItemId, error: msg };
    }
  }

  if (intent === "markSynced") {
    const lineItemId = Number(formData.get("lineItemId"));
    await getDb().invoiceLineItem.update({
      where: { id: lineItemId },
      data: { inventorySynced: true },
    });
    return { ok: true, intent: "markSynced" as const, lineItemId };
  }

  if (intent === "retryShopifySync") {
    const db = getDb();
    const invoice = await db.invoice.findUnique({
      where: { id },
      include: { lineItems: true },
    });
    if (!invoice || invoice.status !== "RECEIVED") {
      return { ok: false, intent: "retryShopifySync" as const, error: "Invoice is not in RECEIVED state" };
    }

    await db.invoice.update({
      where: { id },
      data: { shopifySyncStatus: "SYNCING", shopifySyncStartedAt: new Date(), shopifySyncError: null },
    });

    const errors: string[] = [];

    // Barcode sync — parallel, bounded concurrency
    const barcodeResults = await mapWithConcurrency(
      invoice.lineItems.filter((item) => item.shopifyVariantId && item.barcode),
      6,
      async (item) => {
        try {
          const cached = await db.productCache.findUnique({
            where: { variantId: item.shopifyVariantId! },
            select: { productId: true },
          });
          let productId = cached?.productId ?? null;
          if (!productId) {
            try {
              productId = await getProductIdFromVariant(item.shopifyVariantId!);
            } catch { /* ignore */ }
          }
          if (!productId) return false;
          await updateVariantBarcode(productId, item.shopifyVariantId!, item.barcode!);
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await logFailure("BARCODE_SYNC", item.sku ?? item.description, msg);
          errors.push(msg);
          return false;
        }
      }
    );
    const barcodeCount = barcodeResults.filter(Boolean).length;

    // Cost sync — parallel, bounded concurrency
    const costResults = await mapWithConcurrency(
      invoice.lineItems.filter((item) => item.shopifyInventoryItemId && Number(item.unitCost) > 0),
      6,
      async (item) => {
        try {
          await updateInventoryItemCost(item.shopifyInventoryItemId!, Number(item.unitCost));
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await logFailure("shopify:set-cost", item.sku ?? item.description, msg);
          errors.push(msg);
          return false;
        }
      }
    );
    const costCount = costResults.filter(Boolean).length;

    // Inventory sync for unsynced items only — batched into as few mutations as possible
    let inventoryCount = 0;
    try {
      const locationId = await getLocationId();
      const inventoryTargets = invoice.lineItems.filter(
        (item) => item.shopifyInventoryItemId && item.quantityReceived > 0 && !item.inventorySynced
      );
      const inventoryTargetById = new Map(inventoryTargets.map((item) => [item.id, item]));
      const changes: BatchInventoryChange[] = inventoryTargets.map((item) => ({
        inventoryItemId: item.shopifyInventoryItemId!,
        locationId,
        delta: item.quantityReceived,
        lineItemId: item.id,
      }));
      if (changes.length > 0) {
        const outcome = await batchUpdateInventory(changes);
        if (outcome.succeeded.length > 0) {
          await db.invoiceLineItem.updateMany({
            where: { id: { in: outcome.succeeded.map((lid) => Number(lid)) } },
            data: { inventorySynced: true },
          });
          inventoryCount = outcome.succeeded.length;
        }
        for (const f of outcome.failed) {
          const failedItem = inventoryTargetById.get(Number(f.lineItemId));
          await logFailure("INVENTORY_UPDATE", failedItem?.sku ?? failedItem?.description ?? String(f.lineItemId), f.error);
          errors.push(f.error);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await logFailure("INVENTORY_UPDATE", `Invoice #${invoice.invoiceNumber}`, `Could not fetch location: ${msg}`);
      errors.push(`Could not fetch location: ${msg}`);
    }

    // Opt-in SKU pushes — lines whose inventory has synced. Failures are logged as SKU_SYNC
    // and shown per line; they don't change the invoice's sync status.
    const skuOutcome = await pushPendingSkus(id);

    await db.invoice.update({
      where: { id },
      data: {
        shopifySyncStatus: errors.length > 0 ? "FAILED" : "SYNCED",
        shopifySyncEndedAt: new Date(),
        shopifySyncError: errors.length > 0 ? errors.slice(0, 5).join("; ") : null,
      },
    });

    return { ok: true, intent: "retryShopifySync" as const, barcodeCount, costCount, inventoryCount, skuPushed: skuOutcome.pushed, skuFailed: skuOutcome.failed };
  }

  if (intent === "linkAndSync") {
    const db = getDb();
    const lineItemId = Number(formData.get("lineItemId"));
    const variantId = String(formData.get("variantId") ?? "").trim();
    const productTitle = String(formData.get("productTitle") ?? "").trim();
    const inventoryItemId = String(formData.get("inventoryItemId") ?? "").trim();
    const barcode = (formData.get("barcode") as string | null) || null;
    const priceRaw = parseFloat((formData.get("price") as string | null) ?? "");
    const retailPrice = !isNaN(priceRaw) && priceRaw > 0 ? priceRaw : null;

    if (!variantId || !productTitle || !inventoryItemId) {
      return data({ ok: false, intent: "linkAndSync" as const, lineItemId, error: "Missing required fields" }, { status: 400 });
    }

    const lineItem = await db.invoiceLineItem.update({
      where: { id: lineItemId },
      data: {
        shopifyVariantId: variantId,
        shopifyProductTitle: productTitle,
        shopifyInventoryItemId: inventoryItemId,
        ...(barcode ? { barcode } : {}),
        ...(retailPrice !== null ? { retailPrice } : {}),
      },
      select: { quantityReceived: true, inventorySynced: true },
    });

    let inventorySynced = false;
    let syncError: string | null = null;
    const invoiceForSync = await db.invoice.findUnique({ where: { id }, select: { status: true } });

    if (invoiceForSync?.status === "RECEIVED" && lineItem.quantityReceived > 0 && !lineItem.inventorySynced) {
      try {
        const locationId = await getLocationId();
        await updateInventoryLevel({ inventoryItemId, locationId, quantity: lineItem.quantityReceived, lineItemId });
        await db.invoiceLineItem.update({ where: { id: lineItemId }, data: { inventorySynced: true } });
        inventorySynced = true;
      } catch (err) {
        syncError = err instanceof Error ? err.message : String(err);
        await logFailure("INVENTORY_UPDATE", variantId, `Auto-sync after link failed: ${syncError}`);
      }
    }

    return data({ ok: true, intent: "linkAndSync" as const, lineItemId, inventorySynced, syncError });
  }

  if (intent === "resolveLink") {
    const db = getDb();
    const lineItemId = Number(formData.get("lineItemId"));
    const lineItem = await db.invoiceLineItem.findUnique({
      where: { id: lineItemId },
      select: { shopifyVariantId: true, quantityReceived: true, inventorySynced: true },
    });

    if (!lineItem?.shopifyVariantId) {
      return data({ ok: false, intent: "resolveLink" as const, lineItemId, error: "No matched variant to resolve" }, { status: 400 });
    }

    let inventoryItemId: string | null;
    try {
      inventoryItemId = await resolveInventoryItemId(lineItem.shopifyVariantId);
    } catch (err) {
      return data({ ok: false, intent: "resolveLink" as const, lineItemId, error: err instanceof Error ? err.message : String(err) });
    }

    if (!inventoryItemId) {
      return data({ ok: false, intent: "resolveLink" as const, lineItemId, error: "Could not resolve inventory item from variant" });
    }

    await db.invoiceLineItem.update({ where: { id: lineItemId }, data: { shopifyInventoryItemId: inventoryItemId } });

    let inventorySynced = false;
    const invoiceForSync = await db.invoice.findUnique({ where: { id }, select: { status: true } });
    if (invoiceForSync?.status === "RECEIVED" && lineItem.quantityReceived > 0 && !lineItem.inventorySynced) {
      try {
        const locationId = await getLocationId();
        await updateInventoryLevel({ inventoryItemId, locationId, quantity: lineItem.quantityReceived, lineItemId });
        await db.invoiceLineItem.update({ where: { id: lineItemId }, data: { inventorySynced: true } });
        inventorySynced = true;
      } catch (err) {
        await logFailure("INVENTORY_UPDATE", lineItem.shopifyVariantId, `Auto-sync after resolve failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return data({ ok: true, intent: "resolveLink" as const, lineItemId, inventorySynced });
  }

  if (intent === "relinkAll") {
    const db = getDb();
    const invoice = await db.invoice.findUnique({ where: { id }, include: { lineItems: true } });
    if (!invoice || invoice.status !== "RECEIVED") {
      return data({ ok: false, intent: "relinkAll" as const, error: "Invoice must be in RECEIVED state" });
    }

    const targets = invoice.lineItems.filter(
      (item) => !item.shopifyInventoryItemId && !item.skipped && item.quantityReceived > 0
    );

    let linkedCount = 0;
    let syncedCount = 0;

    let locationId: string | null = null;
    try { locationId = await getLocationId(); } catch { /* non-fatal */ }

    for (const item of targets) {
      let resolvedVariantId: string | null = item.shopifyVariantId;
      let resolvedInventoryItemId: string | null = null;
      let resolvedTitle: string | null = item.shopifyProductTitle;

      // Already has variantId (ProductCache hit) but missing inventoryItemId — resolve it
      if (resolvedVariantId) {
        try { resolvedInventoryItemId = await resolveInventoryItemId(resolvedVariantId); } catch { /* ignore */ }
      }

      // No variantId — full lookup chain
      if (!resolvedVariantId) {
        // 1a: lookupProduct by SKU
        if (item.sku) {
          try {
            const result = await lookupProduct({ sku: item.sku });
            if (result?.product.variants[0]) {
              const v = result.product.variants[0];
              resolvedVariantId = v.id;
              resolvedInventoryItemId = v.inventoryItemId;
              resolvedTitle = result.product.title;
            }
          } catch { /* ignore */ }
        }
        // 1b: ProductCache SKU fallback
        if (!resolvedVariantId && item.sku) {
          try {
            const hit = await db.productCache.findFirst({ where: { sku: { equals: item.sku, mode: "insensitive" } } });
            if (hit) {
              resolvedVariantId = hit.variantId;
              resolvedTitle = hit.title;
              resolvedInventoryItemId = hit.inventoryItemId;
              if (!resolvedInventoryItemId) {
                try { resolvedInventoryItemId = await getInventoryItemIdFromVariant(hit.variantId); } catch { /* ignore */ }
              }
            }
          } catch { /* ignore */ }
        }
        // 2a: lookupProduct by barcode
        if (!resolvedVariantId && item.barcode) {
          try {
            const result = await lookupProduct({ barcode: item.barcode });
            if (result?.product.variants[0]) {
              const v = result.product.variants[0];
              resolvedVariantId = v.id;
              resolvedInventoryItemId = v.inventoryItemId;
              resolvedTitle = result.product.title;
            }
          } catch { /* ignore */ }
        }
        // 2b: ProductCache barcode fallback
        if (!resolvedVariantId && item.barcode) {
          try {
            const hit = await db.productCache.findFirst({ where: { barcode: item.barcode } });
            if (hit) {
              resolvedVariantId = hit.variantId;
              resolvedTitle = hit.title;
              resolvedInventoryItemId = hit.inventoryItemId;
              if (!resolvedInventoryItemId) {
                try { resolvedInventoryItemId = await getInventoryItemIdFromVariant(hit.variantId); } catch { /* ignore */ }
              }
            }
          } catch { /* ignore */ }
        }
      }

      if (!resolvedVariantId || !resolvedInventoryItemId) continue;

      try {
        await db.invoiceLineItem.update({
          where: { id: item.id },
          data: {
            shopifyVariantId: resolvedVariantId,
            shopifyInventoryItemId: resolvedInventoryItemId,
            ...(resolvedTitle ? { shopifyProductTitle: resolvedTitle } : {}),
          },
        });
        linkedCount++;

        if (locationId && item.quantityReceived > 0 && !item.inventorySynced) {
          try {
            await updateInventoryLevel({ inventoryItemId: resolvedInventoryItemId, locationId, quantity: item.quantityReceived, lineItemId: item.id });
            await db.invoiceLineItem.update({ where: { id: item.id }, data: { inventorySynced: true } });
            syncedCount++;
          } catch (err) {
            await logFailure("INVENTORY_UPDATE", item.sku ?? item.description, `Auto-sync after relink failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err) {
        await logFailure("relink-all", item.sku ?? item.description, err instanceof Error ? err.message : String(err));
      }
    }

    return data({ ok: true, intent: "relinkAll" as const, linkedCount, syncedCount, totalTargets: targets.length });
  }

  if (intent === "reverseInventory") {
    const db = getDb();
    const invoice = await db.invoice.findUnique({
      where: { id },
      include: { lineItems: true },
    });
    if (!invoice) throw new Response("Not Found", { status: 404 });

    let locationId: string;
    try {
      locationId = await getLocationId();
    } catch (err) {
      return { ok: false, intent: "reverseInventory" as const, error: "Could not fetch Shopify location ID" };
    }

    let reversedCount = 0;
    const errors: string[] = [];

    for (const item of invoice.lineItems) {
      if (!item.shopifyInventoryItemId) continue;
      const qtyStr = formData.get(`reverseQty_${item.id}`);
      const qty = qtyStr ? Number(qtyStr) : 0;
      if (!qty || qty <= 0) continue;
      try {
        await updateInventoryLevel({
          inventoryItemId: item.shopifyInventoryItemId,
          locationId,
          quantity: -qty,
          lineItemId: item.id,
          keySuffix: "-rev",
        });
        reversedCount++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(item.sku ?? item.description ?? String(item.id));
        await logFailure("INVENTORY_REVERSE", item.sku ?? item.description, msg);
      }
    }

    return { ok: true, intent: "reverseInventory" as const, reversedCount, errors };
  }

  return redirect(`/invoices/${id}`);
}

const PAYMENT_TERMS_LABELS: Record<string, string> = {
  NET30: "Net 30",
  NET60: "Net 60",
  NET90: "Net 90",
  DUE_ON_RECEIPT: "Due on Receipt",
  CUSTOM: "Custom",
};

const STATUS_LABELS: Record<InvoiceStatus, string> = {
  ORDERED: "Ordered",
  DRAFT_RECEIVING: "Receiving Draft",
  RECEIVED: "Received",
  PAID: "Paid",
};

const STATUS_BADGE: Record<InvoiceStatus, string> = {
  ORDERED: "bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300",
  DRAFT_RECEIVING: "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300",
  RECEIVED: "bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300",
  PAID: "bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300",
};

export default function InvoiceDetailPage({ loaderData }: Route.ComponentProps) {
  const { invoice } = loaderData;
  const { vendor, lineItems } = invoice;
  const [searchParams] = useSearchParams();
  const revalidator = useRevalidator();

  // Poll while the background Shopify sync (kicked off right after receiving) is running
  useEffect(() => {
    if (invoice.shopifySyncStatus !== "SYNCING") return;
    const id = setInterval(() => revalidator.revalidate(), 3000);
    return () => clearInterval(id);
  }, [invoice.shopifySyncStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  // SKU inline edit
  const skuFetcher = useFetcher<{
    success: boolean; intent: string; lineItemId: number; sku: string;
    pushed?: boolean; pending?: boolean; pushError?: string | null; error?: string;
  }>();
  const [editingId, setEditingId] = useState<number | null>(null);
  const [skuDraft, setSkuDraft] = useState("");
  const [skuPushChecked, setSkuPushChecked] = useState(false);
  const [savedSkuId, setSavedSkuId] = useState<number | null>(null);
  const [skuOverrides, setSkuOverrides] = useState<Map<number, string>>(new Map());
  // Per-line note after a save: pushed / pending until after receive / blocked or failed reason
  const [skuNotes, setSkuNotes] = useState<Map<number, { tone: "ok" | "warn"; text: string }>>(new Map());

  // Inline conflict check while editing (server re-checks on save)
  const skuCheckFetcher = useFetcher<{ sku: string; conflict: string | null }>();
  const editingItem = editingId != null ? invoice.lineItems.find((li) => li.id === editingId) ?? null : null;
  const skuDraftTrimmed = skuDraft.trim();
  const skuBaseline = (editingItem?.shopifySku ?? skuOverrides.get(editingId ?? -1) ?? editingItem?.sku ?? "").trim();
  const skuChanged = !!editingItem && skuDraftTrimmed !== skuBaseline;
  useEffect(() => {
    if (!editingItem || !skuDraftTrimmed || !skuChanged) return;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ sku: skuDraftTrimmed, invoiceId: String(invoice.id), lineItemId: String(editingItem.id) });
      if (editingItem.shopifyVariantId) params.set("variantId", editingItem.shopifyVariantId);
      skuCheckFetcher.load(`/api/sku-check?${params}`);
    }, 400);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId, skuDraftTrimmed, skuChanged]);
  const skuConflict =
    skuChanged && skuDraftTrimmed && skuCheckFetcher.data?.sku === skuDraftTrimmed ? skuCheckFetcher.data.conflict : null;
  const skuChecking = skuChanged && !!skuDraftTrimmed && (skuCheckFetcher.state !== "idle" || skuCheckFetcher.data?.sku !== skuDraftTrimmed);
  const skuBlankOnLinked =
    !!editingItem?.shopifyVariantId && !skuDraftTrimmed && !!(skuOverrides.get(editingItem.id) ?? editingItem.sku ?? "").trim();
  const canPushSku = !!editingItem?.shopifyVariantId && skuChanged && !skuConflict && !skuChecking && !skuBlankOnLinked;

  useEffect(() => {
    if (skuFetcher.state !== "idle" || !skuFetcher.data || skuFetcher.data.intent !== "updateLineSku") return;
    const { lineItemId, sku, success, pushed, pending, pushError, error } = skuFetcher.data;
    if (!success) {
      setSkuNotes((prev) => new Map(prev).set(lineItemId, { tone: "warn", text: error ?? "Save failed" }));
      return;
    }
    setSkuOverrides((prev) => new Map(prev).set(lineItemId, sku));
    setEditingId(null);
    setSavedSkuId(lineItemId);
    setSkuNotes((prev) => {
      const next = new Map(prev);
      if (pushError) next.set(lineItemId, { tone: "warn", text: pushError });
      else if (pushed) next.set(lineItemId, { tone: "ok", text: "SKU updated in Shopify" });
      else if (pending) next.set(lineItemId, { tone: "ok", text: "SKU will be pushed to Shopify after receive" });
      else next.delete(lineItemId);
      return next;
    });
    const timer = setTimeout(() => setSavedSkuId(null), 2000);
    return () => clearTimeout(timer);
  }, [skuFetcher.state, skuFetcher.data]);

  function handleSaveSku(lineItemId: number) {
    if (skuBlankOnLinked) return;
    const fd = new FormData();
    fd.append("intent", "updateLineSku");
    fd.append("lineItemId", String(lineItemId));
    fd.append("sku", skuDraftTrimmed);
    fd.append("pushToShopify", String(skuPushChecked && canPushSku));
    skuFetcher.submit(fd, { method: "post" });
  }

  // Barcode inline edit
  const barcodeFetcher = useFetcher<{ success: boolean; intent: string; lineItemId: number; barcode: string }>();
  const [editingBarcodeId, setEditingBarcodeId] = useState<number | null>(null);
  const [barcodeDraft, setBarcodeDraft] = useState("");
  const [savedBarcodeId, setSavedBarcodeId] = useState<number | null>(null);
  const [barcodeOverrides, setBarcodeOverrides] = useState<Map<number, string | null>>(new Map());

  useEffect(() => {
    if (barcodeFetcher.state === "idle" && barcodeFetcher.data?.success && barcodeFetcher.data.intent === "updateBarcode") {
      const { lineItemId, barcode } = barcodeFetcher.data;
      setBarcodeOverrides((prev) => new Map(prev).set(lineItemId, barcode || null));
      setEditingBarcodeId(null);
      setSavedBarcodeId(lineItemId);
      const timer = setTimeout(() => setSavedBarcodeId(null), 2000);
      return () => clearTimeout(timer);
    }
  }, [barcodeFetcher.state, barcodeFetcher.data]);

  function handleSaveBarcode(lineItemId: number) {
    const fd = new FormData();
    fd.append("intent", "updateBarcode");
    fd.append("lineItemId", String(lineItemId));
    fd.append("barcode", barcodeDraft);
    barcodeFetcher.submit(fd, { method: "post" });
  }

  // Retail price inline edit
  const retailPriceFetcher = useFetcher<{ success: boolean; intent: string; lineItemId: number; retailPrice: number | null; shopifyUpdated?: boolean; shopifyError?: string | null }>();
  const [editingRpId, setEditingRpId] = useState<number | null>(null);
  const [rpDraft, setRpDraft] = useState("");
  const [savedRpId, setSavedRpId] = useState<number | null>(null);
  const [rpOverrides, setRpOverrides] = useState<Map<number, number | null>>(new Map());
  const [updateShopifyChecked, setUpdateShopifyChecked] = useState<Record<number, boolean>>({});
  const [savedRpShopify, setSavedRpShopify] = useState<{ id: number; updated: boolean; error: string | null } | null>(null);

  useEffect(() => {
    if (retailPriceFetcher.state === "idle" && retailPriceFetcher.data?.success && retailPriceFetcher.data.intent === "updateRetailPrice") {
      const { lineItemId, retailPrice, shopifyUpdated, shopifyError } = retailPriceFetcher.data;
      setRpOverrides((prev) => new Map(prev).set(lineItemId, retailPrice));
      setEditingRpId(null);
      setSavedRpId(lineItemId);
      if (shopifyUpdated || shopifyError != null) {
        setSavedRpShopify({ id: lineItemId, updated: shopifyUpdated ?? false, error: shopifyError ?? null });
      }
      const timer = setTimeout(() => {
        setSavedRpId(null);
        setSavedRpShopify(null);
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [retailPriceFetcher.state, retailPriceFetcher.data]);

  function handleSaveRetailPrice(lineItemId: number) {
    const fd = new FormData();
    fd.append("intent", "updateRetailPrice");
    fd.append("lineItemId", String(lineItemId));
    fd.append("retailPrice", rpDraft);
    fd.append("updateShopify", String(!!updateShopifyChecked[lineItemId]));
    retailPriceFetcher.submit(fd, { method: "post" });
  }

  // ── Retry Shopify sync ───────────────────────────────────────────────────
  const retrySyncFetcher = useFetcher<{ ok: boolean; intent: "retryShopifySync"; barcodeCount?: number; costCount?: number; inventoryCount?: number; skuPushed?: number; skuFailed?: number; error?: string }>();
  const isRetrying = retrySyncFetcher.state !== "idle";
  const retrySyncResult =
    retrySyncFetcher.state === "idle" && retrySyncFetcher.data?.intent === "retryShopifySync"
      ? retrySyncFetcher.data
      : null;

  // Revalidate loader data after a successful retry so the table reflects updated sync state
  useEffect(() => {
    if (retrySyncResult?.ok) {
      revalidator.revalidate();
    }
  }, [retrySyncResult]); // eslint-disable-line react-hooks/exhaustive-deps

  // Items that have a Shopify link but inventory was never synced
  const skuPushFailedLines = invoice.lineItems.filter((li) => li.pushSkuToShopify && li.skuPushError);
  const unsyncedLinkedCount = lineItems.filter(
    (item) => item.shopifyInventoryItemId && !item.inventorySynced && item.quantityReceived > 0
  ).length;

  // ── Reverse inventory panel ───────────────────────────────────────────────
  const reverseFetcher = useFetcher<{ ok: boolean; intent: "reverseInventory"; reversedCount?: number; errors?: string[]; error?: string }>();
  const isReversing = reverseFetcher.state !== "idle";
  const reverseResult =
    reverseFetcher.state === "idle" && reverseFetcher.data?.intent === "reverseInventory"
      ? reverseFetcher.data
      : null;
  const [showReversePanel, setShowReversePanel] = useState(false);
  const linkedItems = lineItems.filter((item) => item.shopifyInventoryItemId);
  const [reverseQtys, setReverseQtys] = useState<Record<number, string>>(() =>
    Object.fromEntries(
      linkedItems.map((item) => [item.id, String(item.quantityReceived ?? item.quantityOrdered)])
    )
  );

  function handleApplyReversals() {
    const fd = new FormData();
    fd.append("intent", "reverseInventory");
    for (const [itemId, qty] of Object.entries(reverseQtys)) {
      fd.append(`reverseQty_${itemId}`, qty);
    }
    reverseFetcher.submit(fd, { method: "post" });
  }

  // ── Mark as synced ────────────────────────────────────────────────────────
  const markSyncedFetcher = useFetcher<{ ok: boolean; intent: "markSynced"; lineItemId: number }>();
  const [localSynced, setLocalSynced] = useState<Set<number>>(new Set());

  useEffect(() => {
    if (markSyncedFetcher.state === "idle" && markSyncedFetcher.data?.ok && markSyncedFetcher.data.intent === "markSynced") {
      setLocalSynced((prev) => new Set(prev).add(markSyncedFetcher.data!.lineItemId));
    }
  }, [markSyncedFetcher.state, markSyncedFetcher.data]);

  // ── Unlinked items management ─────────────────────────────────────────────
  const skipFetcher = useFetcher<{ ok: boolean; intent: "skipItem"; lineItemId: number }>();
  const createProductFetcher = useFetcher<{ ok: boolean; intent: "createSkeletonProduct"; lineItemId: number; error?: string }>();
  const linkFetcher = useFetcher<{ ok: boolean; intent: "linkAndSync"; lineItemId: number; inventorySynced?: boolean; syncError?: string | null; error?: string }>();
  const searchFetcher = useFetcher<ProductSearchResult[]>();
  const relinkAllFetcher = useFetcher<{ ok: boolean; intent: "relinkAll"; linkedCount?: number; syncedCount?: number; totalTargets?: number; error?: string }>();
  const resolveLinkFetcher = useFetcher<{ ok: boolean; intent: "resolveLink"; lineItemId: number; inventorySynced?: boolean; error?: string }>();

  const [openSearchItemId, setOpenSearchItemId] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [linkingItemId, setLinkingItemId] = useState<number | null>(null);
  const [hiddenItemIds, setHiddenItemIds] = useState<Set<number>>(new Set());
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isRelinkingAll = relinkAllFetcher.state !== "idle";

  useEffect(() => {
    if (skipFetcher.state === "idle" && skipFetcher.data?.ok && skipFetcher.data.intent === "skipItem") {
      setHiddenItemIds((prev) => new Set(prev).add(skipFetcher.data!.lineItemId));
    }
  }, [skipFetcher.state, skipFetcher.data]);

  useEffect(() => {
    if (createProductFetcher.state === "idle" && createProductFetcher.data?.ok && createProductFetcher.data.intent === "createSkeletonProduct") {
      setHiddenItemIds((prev) => new Set(prev).add(createProductFetcher.data!.lineItemId));
    }
  }, [createProductFetcher.state, createProductFetcher.data]);

  useEffect(() => {
    if (linkFetcher.state === "idle" && linkFetcher.data?.ok && linkingItemId !== null) {
      setHiddenItemIds((prev) => new Set(prev).add(linkingItemId));
      setLinkingItemId(null);
      setOpenSearchItemId(null);
      setSearchQuery("");
      revalidator.revalidate();
    }
  }, [linkFetcher.state, linkFetcher.data, linkingItemId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (relinkAllFetcher.state === "idle" && relinkAllFetcher.data?.ok && relinkAllFetcher.data.intent === "relinkAll") {
      revalidator.revalidate();
    }
  }, [relinkAllFetcher.state, relinkAllFetcher.data]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (resolveLinkFetcher.state === "idle" && resolveLinkFetcher.data?.ok && resolveLinkFetcher.data.intent === "resolveLink") {
      setHiddenItemIds((prev) => new Set(prev).add(resolveLinkFetcher.data!.lineItemId));
      revalidator.revalidate();
    }
  }, [resolveLinkFetcher.state, resolveLinkFetcher.data]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleSelectVariant(itemId: number, result: ProductSearchResult) {
    setLinkingItemId(itemId);
    const fd = new FormData();
    fd.append("intent", "linkAndSync");
    fd.append("lineItemId", String(itemId));
    fd.append("variantId", result.variantId);
    fd.append("productTitle", result.productTitle);
    fd.append("inventoryItemId", result.inventoryItemId);
    if (result.barcode) fd.append("barcode", result.barcode);
    if (result.price != null) fd.append("price", String(result.price));
    linkFetcher.submit(fd, { method: "post" });
  }

  // ── Add as variant to existing product ────────────────────────────────────
  type VariantParentProduct = { productId: string; productTitle: string; vendor: string; productOptions: { id: string; name: string; values: string[] }[] };
  const addVariantFetcher = useFetcher<{ ok: boolean; intent: "addVariantToExistingProduct"; lineItemId: number; error?: string }>();
  const variantProductSearchFetcher = useFetcher<ProductSearchResult[]>();
  const [addVariantItemId, setAddVariantItemId] = useState<number | null>(null);
  const [variantProductQuery, setVariantProductQuery] = useState("");
  const [variantSelectedProduct, setVariantSelectedProduct] = useState<VariantParentProduct | null>(null);
  const [variantOptionValues, setVariantOptionValues] = useState<Record<string, string>>({});
  const [variantSku, setVariantSku] = useState("");
  const [variantCost, setVariantCost] = useState("");
  const [variantPrice, setVariantPrice] = useState("");
  const [variantBarcode, setVariantBarcode] = useState("");
  const variantImageRef = useRef<HTMLInputElement>(null);
  const variantSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isAddingVariant = addVariantFetcher.state !== "idle";

  const variantProductResults: ProductSearchResult[] = Array.isArray(variantProductSearchFetcher.data) ? variantProductSearchFetcher.data : [];
  const variantGroupedProducts: VariantParentProduct[] = [];
  {
    const seen = new Set<string>();
    for (const r of variantProductResults) {
      if (seen.has(r.productId)) continue;
      seen.add(r.productId);
      variantGroupedProducts.push({ productId: r.productId, productTitle: r.productTitle, vendor: r.vendor, productOptions: r.productOptions });
    }
  }

  useEffect(() => {
    if (addVariantFetcher.state === "idle" && addVariantFetcher.data?.ok && addVariantFetcher.data.intent === "addVariantToExistingProduct") {
      setHiddenItemIds((prev) => new Set(prev).add(addVariantFetcher.data!.lineItemId));
      setAddVariantItemId(null);
      setVariantSelectedProduct(null);
      revalidator.revalidate();
    }
  }, [addVariantFetcher.state, addVariantFetcher.data]); // eslint-disable-line react-hooks/exhaustive-deps

  function openAddVariantPanel(item: (typeof lineItems)[number]) {
    setAddVariantItemId(item.id);
    setOpenSearchItemId(null);
    setVariantProductQuery("");
    setVariantSelectedProduct(null);
    setVariantOptionValues({});
    setVariantSku(item.sku ?? "");
    setVariantCost(Number(item.unitCost).toFixed(2));
    setVariantPrice(item.retailPrice != null ? Number(item.retailPrice).toFixed(2) : "");
    setVariantBarcode(item.barcode ?? "");
  }

  function selectVariantProduct(p: VariantParentProduct) {
    setVariantSelectedProduct(p);
    setVariantOptionValues(Object.fromEntries(p.productOptions.map((o) => [o.name, ""])));
  }

  function submitAddVariant(lineItemId: number) {
    if (!variantSelectedProduct) return;
    const fd = new FormData();
    fd.append("intent", "addVariantToExistingProduct");
    fd.append("lineItemId", String(lineItemId));
    fd.append("productId", variantSelectedProduct.productId);
    fd.append("productTitle", variantSelectedProduct.productTitle);
    fd.append("sku", variantSku);
    fd.append("barcode", variantBarcode);
    fd.append("cost", variantCost);
    fd.append("price", variantPrice);
    const optionValues = variantSelectedProduct.productOptions
      .map((o) => ({ optionName: o.name, name: (variantOptionValues[o.name] ?? "").trim() }))
      .filter((ov) => ov.name);
    fd.append("optionValues", JSON.stringify(optionValues));
    const file = variantImageRef.current?.files?.[0];
    if (file) fd.append("image", file);
    addVariantFetcher.submit(fd, { method: "post", encType: "multipart/form-data" });
  }

  // Truly unlinked = no Shopify variant at all. Items that have a variantId but are
  // still missing their inventoryItemId belong in partiallyLinkedItems below, not here —
  // shopifyInventoryItemId must never gate this filter.
  const unlinkedItems = lineItems.filter(
    (item) =>
      !item.shopifyVariantId &&
      !item.skipped &&
      !hiddenItemIds.has(item.id) &&
      (invoice.status === "ORDERED" || invoice.status === "DRAFT_RECEIVING" || item.quantityReceived > 0)
  );
  // Matched a product via ProductCache (has a variant) but still needs its inventoryItemId resolved
  const partiallyLinkedItems = lineItems.filter(
    (item) =>
      !!item.shopifyVariantId &&
      !item.shopifyInventoryItemId &&
      !item.skipped &&
      !hiddenItemIds.has(item.id) &&
      (invoice.status === "ORDERED" || invoice.status === "DRAFT_RECEIVING" || item.quantityReceived > 0)
  );
  const relinkAllResult = relinkAllFetcher.state === "idle" && relinkAllFetcher.data?.intent === "relinkAll" ? relinkAllFetcher.data : null;

  return (
    <main className="p-8 max-w-5xl mx-auto">
      <div className="flex items-center gap-3 mb-6">
        <Link
          to="/invoices"
          className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100 transition-colors"
        >
          ← Invoices
        </Link>
        <span className="text-gray-300 dark:text-gray-600">/</span>
        <h2 className="text-xl font-semibold text-gray-800 dark:text-gray-100">{invoice.invoiceNumber}</h2>
      </div>

      {/* CSV import summary banner */}
      {searchParams.has("imported") && (() => {
        const imported = Number(searchParams.get("imported"));
        const skippedZero = Number(searchParams.get("skippedZero") ?? 0);
        const parts = [`${imported} imported`];
        if (skippedZero > 0) parts.push(`${skippedZero} skipped (zero quantity)`);
        return (
          <div className="mb-4 px-4 py-3 rounded-lg bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-700 text-sm text-blue-800 dark:text-blue-200">
            CSV import complete: {parts.join(", ")}.
          </div>
        );
      })()}

      {/* Header card */}
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-6 mb-6">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-6">
          {vendor && (
          <div>
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Vendor</p>
            <p className="text-sm font-medium text-gray-800 dark:text-gray-100">{vendor.name}</p>
          </div>
          )}
          {invoice.supplier && (
            <div>
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Supplier</p>
              <p className="text-sm font-medium text-gray-800 dark:text-gray-100">{invoice.supplier.name}</p>
            </div>
          )}
          <div>
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Invoice Date</p>
            <p className="text-sm text-gray-800 dark:text-gray-100">
              {invoice.invoiceDate ? new Date(invoice.invoiceDate).toLocaleDateString() : "—"}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Due Date</p>
            <p className="text-sm text-gray-800 dark:text-gray-100">
              {invoice.dueDate ? new Date(invoice.dueDate).toLocaleDateString() : "—"}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Payment Terms</p>
            <p className="text-sm text-gray-800 dark:text-gray-100">
              {invoice.paymentTerms ? (PAYMENT_TERMS_LABELS[invoice.paymentTerms] ?? invoice.paymentTerms) : "—"}
            </p>
          </div>
          {(invoice as { paymentTermsNotes?: string | null }).paymentTermsNotes && (
            <div className="col-span-2">
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Payment Terms Notes</p>
              <p className="text-sm text-gray-800 dark:text-gray-100 whitespace-pre-line">
                {(invoice as { paymentTermsNotes?: string | null }).paymentTermsNotes}
              </p>
            </div>
          )}
          <div>
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Status</p>
            <span
              className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE[invoice.status]}`}
            >
              {STATUS_LABELS[invoice.status]}
            </span>
          </div>
          {(invoice.shippingCost !== null && invoice.shippingCost !== 0) && (
            <div>
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Shipping</p>
              <p className="text-sm text-gray-800 dark:text-gray-100">
                ${Number(invoice.shippingCost).toFixed(2)}
              </p>
            </div>
          )}
          {(invoice.adjustments !== null && invoice.adjustments !== 0) && (
            <div>
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Adjustments</p>
              <p className="text-sm text-gray-800 dark:text-gray-100">
                {Number(invoice.adjustments) >= 0 ? "+" : ""}${Number(invoice.adjustments).toFixed(2)}
              </p>
            </div>
          )}
          <div>
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Total</p>
            <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">
              ${Number(invoice.total).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </p>
          </div>
        </div>
      </div>

      {/* Action buttons */}
      <div className="flex items-center gap-3 mb-6">
        {invoice.status === "ORDERED" && (
          <Link
            to={`/invoices/${invoice.id}/receive`}
            className="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg px-4 py-2 transition-colors"
          >
            Begin Receiving
          </Link>
        )}
        {invoice.status === "DRAFT_RECEIVING" && (
          <Link
            to={`/invoices/${invoice.id}/receive`}
            className="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg px-4 py-2 transition-colors"
          >
            Resume Receiving
          </Link>
        )}
        {["ORDERED", "RECEIVED", "PAID"].includes(invoice.status) && (
          <Link
            to={`/invoices/${invoice.id}/edit`}
            className="text-sm font-medium px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
          >
            {invoice.status === "ORDERED" ? "Edit Invoice" : "Edit Invoice Details"}
          </Link>
        )}
        {invoice.status === "ORDERED" && (
          <a
            href={`/invoices/${invoice.id}/po-print`}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 text-sm font-medium px-4 py-2 rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 transition-colors"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            Download PO
          </a>
        )}
        {invoice.status === "RECEIVED" && (
          <Form method="post">
            <input type="hidden" name="intent" value="markPaid" />
            <button
              type="submit"
              className="bg-green-600 hover:bg-green-700 text-white text-sm font-medium rounded-lg px-4 py-2 transition-colors"
            >
              Mark as Paid
            </button>
          </Form>
        )}
        {(invoice.status === "RECEIVED" || invoice.status === "PAID") && (
          <a
            href={`/invoices/${invoice.id}/receiving-summary`}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 text-sm font-medium px-4 py-2 rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 transition-colors"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            Receiving Summary
          </a>
        )}
        {invoice.status === "RECEIVED" && (
          <div className="flex flex-col gap-1.5">
            {invoice.shopifySyncStatus === "SYNCING" && (
              <p className="flex items-center gap-1.5 text-xs text-blue-700 dark:text-blue-400">
                <svg className="animate-spin h-3.5 w-3.5" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                Syncing to Shopify in background…
              </p>
            )}
            {invoice.shopifySyncStatus === "FAILED" && !retrySyncResult && (
              <p className="text-xs text-red-500 dark:text-red-400">
                Background Shopify sync failed{invoice.shopifySyncError ? `: ${invoice.shopifySyncError}` : ""} — use Retry Shopify Sync below.
              </p>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const fd = new FormData();
                  fd.append("intent", "retryShopifySync");
                  retrySyncFetcher.submit(fd, { method: "post" });
                }}
                disabled={isRetrying}
                className="flex items-center gap-2 text-sm font-medium px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
              >
                {isRetrying ? (
                  <>
                    <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    Syncing…
                  </>
                ) : "Retry Shopify Sync"}
              </button>
              {retrySyncResult?.ok && (
                <span className="text-xs text-green-600 dark:text-green-400">
                  {retrySyncResult.inventoryCount} inventory, {retrySyncResult.barcodeCount} barcodes, {retrySyncResult.costCount} costs synced
                  {(retrySyncResult.skuPushed ?? 0) > 0 ? `, ${retrySyncResult.skuPushed} SKU${retrySyncResult.skuPushed !== 1 ? "s" : ""} updated` : ""}
                  {(retrySyncResult.skuFailed ?? 0) > 0 ? ` (${retrySyncResult.skuFailed} SKU update${retrySyncResult.skuFailed !== 1 ? "s" : ""} failed — see line notes)` : ""}
                </span>
              )}
              {retrySyncResult?.ok === false && (
                <span className="text-xs text-red-500 dark:text-red-400">{retrySyncResult.error}</span>
              )}
            </div>
            {skuPushFailedLines.length > 0 && (
              <p className="text-xs text-amber-700 dark:text-amber-400 max-w-xl">
                {skuPushFailedLines.length} SKU update{skuPushFailedLines.length !== 1 ? "s" : ""} not pushed to Shopify
                {skuPushFailedLines.length === 1 ? `: ${skuPushFailedLines[0].skuPushError}` : " — see the notes under each SKU"}. Fix the SKU and use Retry Shopify Sync; details are in the Failures log (SKU_SYNC).
              </p>
            )}
            {unsyncedLinkedCount > 0 && !retrySyncResult && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                {unsyncedLinkedCount} item{unsyncedLinkedCount !== 1 ? "s" : ""} {unsyncedLinkedCount !== 1 ? "have" : "has"} a Shopify link but inventory was not synced — use Retry Shopify Sync to update {unsyncedLinkedCount !== 1 ? "them" : "it"}.
              </p>
            )}
          </div>
        )}
        <Form
          method="post"
          className="ml-auto"
          onSubmit={(e) => {
            if (!window.confirm(`Delete invoice #${invoice.invoiceNumber} and all its line items? This cannot be undone.`)) {
              e.preventDefault();
            }
          }}
        >
          <input type="hidden" name="intent" value="deleteInvoice" />
          <button
            type="submit"
            className="border border-red-300 dark:border-red-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 text-sm font-medium rounded-lg px-4 py-2 transition-colors"
          >
            Delete Invoice
          </button>
        </Form>
      </div>

      {/* Line items table */}
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 overflow-hidden">
        <div className="overflow-x-auto">
        <table className="w-full text-sm min-w-[860px]">
          <thead>
            <tr className="bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">SKU</th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Description</th>
              <th className="text-right px-3 py-3 font-medium text-gray-600 dark:text-gray-400">Qty</th>
              <th className="text-right px-3 py-3 font-medium text-gray-600 dark:text-gray-400">Unit Cost</th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Barcode</th>
              <th className="text-right px-3 py-3 font-medium text-gray-600 dark:text-gray-400">Retail</th>
              <th className="text-right px-3 py-3 font-medium text-gray-600 dark:text-gray-400 w-16">Margin</th>
              <th className="text-center px-3 py-3 font-medium text-gray-600 dark:text-gray-400 w-16">Sync</th>
              <th className="text-right px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Total</th>
            </tr>
          </thead>
          <tbody>
            {lineItems.map((item, i) => {
              const lineTotal = item.quantityOrdered * Number(item.unitCost);
              const currentRp = rpOverrides.has(item.id) ? rpOverrides.get(item.id) ?? null : item.retailPrice;
              return (
                <tr
                  key={item.id}
                  className={`group ${i < lineItems.length - 1 ? "border-b border-gray-100 dark:border-gray-700" : ""}`}
                >
                  <td className="px-4 py-3 min-w-[110px]">
                    {editingId === item.id ? (
                      <div>
                      <div className="flex items-center gap-1.5">
                        <input
                          autoFocus
                          type="text"
                          value={skuDraft}
                          onChange={(e) => setSkuDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") handleSaveSku(item.id);
                            if (e.key === "Escape") setEditingId(null);
                          }}
                          className="font-mono text-sm border border-gray-300 dark:border-gray-600 rounded px-2 py-0.5 w-28 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          placeholder="SKU"
                        />
                        <button
                          type="button"
                          onClick={() => handleSaveSku(item.id)}
                          disabled={skuFetcher.state !== "idle"}
                          className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 disabled:text-gray-400"
                        >
                          {skuFetcher.state !== "idle" ? "Saving…" : "Save"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                        >
                          Cancel
                        </button>
                      </div>
                      {skuBlankOnLinked && (
                        <p className="mt-1 text-xs text-red-600 dark:text-red-400">SKU can't be blank on a linked line.</p>
                      )}
                      {skuConflict && (
                        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400 max-w-[16rem]">{skuConflict}.</p>
                      )}
                      {item.shopifyVariantId && skuChanged && (
                        <label className={`mt-1 flex items-center gap-1.5 ${canPushSku ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}>
                          <input
                            type="checkbox"
                            checked={skuPushChecked && canPushSku}
                            disabled={!canPushSku}
                            onChange={(e) => setSkuPushChecked(e.target.checked)}
                            className="h-3 w-3 rounded border-gray-300 dark:border-gray-600 text-indigo-600 focus:ring-indigo-500"
                          />
                          <span className="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                            Also update SKU in Shopify{skuChecking ? " (checking…)" : ""}
                          </span>
                        </label>
                      )}
                      </div>
                    ) : (
                      <div>
                      <div className="flex items-center gap-1.5">
                        <span className={`font-mono ${(skuOverrides.get(item.id) ?? item.sku) ? "text-gray-700 dark:text-gray-200" : "text-gray-400 dark:text-gray-500 italic"}`}>
                          {(skuOverrides.get(item.id) ?? item.sku) || "— no SKU"}
                        </span>
                        {savedSkuId === item.id ? (
                          <span className="text-green-600 dark:text-green-400 text-xs font-medium">✓</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(item.id);
                              setSkuDraft(skuOverrides.get(item.id) ?? item.sku ?? "");
                              setSkuPushChecked(false);
                            }}
                            className={`text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors ${(skuOverrides.get(item.id) ?? item.sku) ? "opacity-0 group-hover:opacity-100" : ""}`}
                            title="Edit SKU"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="w-3.5 h-3.5">
                              <path d="M13.488 2.513a1.75 1.75 0 0 0-2.475 0L6.75 6.774a2.75 2.75 0 0 0-.596.892l-.68 1.865a.25.25 0 0 0 .32.32l1.865-.68c.341-.125.65-.318.892-.596l4.261-4.263a1.75 1.75 0 0 0 0-2.475ZM3.75 12.5a.25.25 0 0 0-.25.25v.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-.5a.25.25 0 0 0-.25-.25h-8.5Z" />
                            </svg>
                          </button>
                        )}
                      </div>
                      {(() => {
                        const note = skuNotes.get(item.id);
                        if (note) {
                          return (
                            <p className={`mt-0.5 text-xs max-w-[16rem] ${note.tone === "ok" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}`}>{note.text}</p>
                          );
                        }
                        if (item.pushSkuToShopify) {
                          return (
                            <p
                              className={`mt-0.5 text-xs max-w-[16rem] ${item.skuPushError ? "text-amber-700 dark:text-amber-400" : "text-gray-500 dark:text-gray-400"}`}
                              title={item.skuPushError ?? undefined}
                            >
                              {item.skuPushError ? `SKU not pushed to Shopify: ${item.skuPushError}` : "SKU push to Shopify pending (after receive)"}
                            </p>
                          );
                        }
                        return null;
                      })()}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                    <div>{item.description}</div>
                    {item.shopifyProductTitle && item.shopifyProductTitle !== item.description && (
                      <div className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">{item.shopifyProductTitle}</div>
                    )}
                    {item.shopifyVariantId && (
                      <div
                        className={`flex items-start gap-1 text-xs mt-0.5 ${item.shopifyInventoryItemId ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}
                      >
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true">
                          <path d="M9.019 2.578a2.75 2.75 0 0 1 3.889 3.889l-1.777 1.777a.75.75 0 0 0 1.06 1.06l1.778-1.776a4.25 4.25 0 0 0-6.01-6.01L5.182 4.196a4.25 4.25 0 0 0 .927 6.712.75.75 0 1 0 .734-1.309 2.75 2.75 0 0 1-.6-4.343l2.776-2.678Z" />
                          <path d="M6.981 13.422a2.75 2.75 0 0 1-3.889-3.889l1.777-1.777a.75.75 0 1 0-1.06-1.06L2.03 8.472a4.25 4.25 0 0 0 6.01 6.01l2.777-2.678a4.25 4.25 0 0 0-.927-6.712.75.75 0 1 0-.734 1.309 2.75 2.75 0 0 1 .6 4.343l-2.776 2.678Z" />
                        </svg>
                        <span title={item.shopifyInventoryItemId ? item.shopifyVariantId : `${item.shopifyVariantId} — missing inventory link`}>
                          {item.shopifyInventoryItemId ? "Linked" : "Partial link"}: {item.shopifyProductTitle || "Shopify variant"}
                          {item.shopifyVariantTitle && item.shopifyVariantTitle !== "Default Title" ? ` — ${item.shopifyVariantTitle}` : ""}
                        </span>
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right text-gray-700 dark:text-gray-200 whitespace-nowrap">{item.quantityOrdered}</td>
                  <td className="px-3 py-3 text-right text-gray-700 dark:text-gray-200 whitespace-nowrap">
                    ${Number(item.unitCost).toFixed(2)}
                  </td>
                  <td className="px-4 py-3 min-w-[130px]">
                    {editingBarcodeId === item.id ? (
                      <div className="flex items-center gap-1.5">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 shrink-0" aria-hidden="true">
                          <rect x="2" y="4" width="3" height="16" rx="0.5" />
                          <rect x="7" y="4" width="1.5" height="16" rx="0.5" />
                          <rect x="10.5" y="4" width="3" height="16" rx="0.5" />
                          <rect x="15.5" y="4" width="1.5" height="16" rx="0.5" />
                          <rect x="19" y="4" width="3" height="16" rx="0.5" />
                        </svg>
                        <input
                          autoFocus
                          type="text"
                          value={barcodeDraft}
                          onChange={(e) => setBarcodeDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); handleSaveBarcode(item.id); }
                            if (e.key === "Escape") setEditingBarcodeId(null);
                          }}
                          className="font-mono text-sm border border-gray-300 dark:border-gray-600 rounded px-2 py-0.5 w-32 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          placeholder="Barcode"
                        />
                        <button
                          type="button"
                          onClick={() => handleSaveBarcode(item.id)}
                          disabled={barcodeFetcher.state !== "idle"}
                          className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 disabled:text-gray-400"
                        >
                          {barcodeFetcher.state !== "idle" ? "Saving…" : "Save"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingBarcodeId(null)}
                          className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        {savedBarcodeId === item.id ? (
                          <span className="text-green-600 dark:text-green-400 text-xs font-medium">✓</span>
                        ) : null}
                        <span
                          className={`font-mono text-sm ${(barcodeOverrides.has(item.id) ? barcodeOverrides.get(item.id) : item.barcode) ? "text-gray-700 dark:text-gray-200" : "text-gray-400 dark:text-gray-500 italic"}`}
                        >
                          {(barcodeOverrides.has(item.id) ? barcodeOverrides.get(item.id) : item.barcode) || "— no barcode"}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingBarcodeId(item.id);
                            setBarcodeDraft((barcodeOverrides.has(item.id) ? barcodeOverrides.get(item.id) : item.barcode) ?? "");
                          }}
                          className="text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors opacity-0 group-hover:opacity-100"
                          title="Edit barcode"
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="w-3.5 h-3.5">
                            <path d="M13.488 2.513a1.75 1.75 0 0 0-2.475 0L6.75 6.774a2.75 2.75 0 0 0-.596.892l-.68 1.865a.25.25 0 0 0 .32.32l1.865-.68c.341-.125.65-.318.892-.596l4.261-4.263a1.75 1.75 0 0 0 0-2.475ZM3.75 12.5a.25.25 0 0 0-.25.25v.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-.5a.25.25 0 0 0-.25-.25h-8.5Z" />
                          </svg>
                        </button>
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3 min-w-[100px]">
                    {editingRpId === item.id ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <input
                            autoFocus
                            type="number"
                            min="0"
                            step="0.01"
                            value={rpDraft}
                            onChange={(e) => setRpDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleSaveRetailPrice(item.id);
                              if (e.key === "Escape") setEditingRpId(null);
                            }}
                            className="text-sm border border-gray-300 dark:border-gray-600 rounded px-2 py-0.5 w-24 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-right"
                            placeholder="0.00"
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveRetailPrice(item.id)}
                            disabled={retailPriceFetcher.state !== "idle"}
                            className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 disabled:text-gray-400"
                          >
                            {retailPriceFetcher.state !== "idle" ? "Saving…" : "Save"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingRpId(null)}
                            className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                          >
                            Cancel
                          </button>
                        </div>
                        {item.shopifyVariantId && (
                          <label className="flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={!!updateShopifyChecked[item.id]}
                              onChange={(e) => setUpdateShopifyChecked((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                              className="rounded border-gray-300 dark:border-gray-600 text-indigo-600 focus:ring-indigo-500 focus:ring-offset-0"
                            />
                            <span className="text-xs text-gray-500 dark:text-gray-400">Also update in Shopify</span>
                          </label>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          {savedRpId === item.id ? (
                            <span className="text-green-600 dark:text-green-400 text-xs font-medium">✓</span>
                          ) : null}
                          <span className={`text-sm whitespace-nowrap ${currentRp ? "text-gray-700 dark:text-gray-200" : "text-gray-400 dark:text-gray-500 italic"}`}>
                            {currentRp ? `$${currentRp.toFixed(2)}` : "— no price"}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingRpId(item.id);
                              setRpDraft(currentRp ? String(currentRp) : "");
                            }}
                            className={`text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors ${currentRp ? "opacity-0 group-hover:opacity-100" : ""}`}
                            title="Edit retail price"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="w-3.5 h-3.5">
                              <path d="M13.488 2.513a1.75 1.75 0 0 0-2.475 0L6.75 6.774a2.75 2.75 0 0 0-.596.892l-.68 1.865a.25.25 0 0 0 .32.32l1.865-.68c.341-.125.65-.318.892-.596l4.261-4.263a1.75 1.75 0 0 0 0-2.475ZM3.75 12.5a.25.25 0 0 0-.25.25v.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-.5a.25.25 0 0 0-.25-.25h-8.5Z" />
                            </svg>
                          </button>
                        </div>
                        {savedRpShopify?.id === item.id && (
                          savedRpShopify.error ? (
                            <span className="text-xs text-red-500 dark:text-red-400">Shopify update failed</span>
                          ) : savedRpShopify.updated ? (
                            <span className="text-xs text-green-600 dark:text-green-400">Updated in Shopify</span>
                          ) : null
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right whitespace-nowrap">
                    {(() => {
                      const uc = Number(item.unitCost);
                      if (!currentRp || !uc) return <span className="text-gray-400 dark:text-gray-500 text-sm">—</span>;
                      const pct = ((currentRp - uc) / currentRp) * 100;
                      const color = pct >= 40 ? "text-green-600 dark:text-green-400" : pct >= 20 ? "text-amber-600 dark:text-amber-400" : "text-red-600 dark:text-red-400";
                      return <span className={`text-sm font-medium tabular-nums ${color}`}>{pct.toFixed(1)}%</span>;
                    })()}
                  </td>
                  <td className="px-3 py-3 text-center">
                    {(() => {
                      const isSynced = localSynced.has(item.id) || item.inventorySynced;
                      const isReceived = item.quantityReceived > 0;
                      const isLinked = !!item.shopifyInventoryItemId;
                      const isMarkingThis =
                        markSyncedFetcher.state !== "idle" &&
                        Number(markSyncedFetcher.formData?.get("lineItemId")) === item.id;

                      if (!isLinked) {
                        return <span className="text-gray-300 dark:text-gray-600 text-sm">—</span>;
                      }
                      if (isSynced) {
                        return <span className="text-green-500 text-base" title="Inventory synced to Shopify">✓</span>;
                      }
                      if (!isReceived) {
                        return <span className="text-gray-400 dark:text-gray-500 text-sm" title="Not yet received">—</span>;
                      }
                      return (
                        <div className="flex flex-col items-center gap-0.5">
                          <span className="text-red-500 text-base" title="Inventory not synced">✗</span>
                          <button
                            type="button"
                            onClick={() => {
                              const fd = new FormData();
                              fd.append("intent", "markSynced");
                              fd.append("lineItemId", String(item.id));
                              markSyncedFetcher.submit(fd, { method: "post" });
                            }}
                            disabled={isMarkingThis}
                            className="text-xs text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 underline underline-offset-1 disabled:opacity-50 leading-tight"
                            title="Mark as synced — inventory was updated manually in Shopify"
                          >
                            {isMarkingThis ? "…" : "Mark"}
                          </button>
                        </div>
                      );
                    })()}
                  </td>
                  <td className="px-4 py-3 text-right font-medium text-gray-800 dark:text-gray-100 whitespace-nowrap">
                    ${lineTotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            {(() => {
              const subtotal = lineItems.reduce((s, i) => s + i.quantityOrdered * i.unitCost, 0);
              const shipping = invoice.shippingCost ?? 0;
              const adj = invoice.adjustments ?? 0;
              const showBreakdown = shipping !== 0 || adj !== 0;
              return (
                <>
                  {showBreakdown && (
                    <>
                      <tr className="border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
                        <td colSpan={8} className="px-4 py-2 text-sm text-gray-500 dark:text-gray-400 text-right">Subtotal</td>
                        <td className="px-4 py-2 text-right text-sm text-gray-600 dark:text-gray-300 tabular-nums">${subtotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                      </tr>
                      {shipping !== 0 && (
                        <tr className="bg-gray-50 dark:bg-gray-800">
                          <td colSpan={8} className="px-4 py-2 text-sm text-gray-500 dark:text-gray-400 text-right">Shipping</td>
                          <td className="px-4 py-2 text-right text-sm text-gray-600 dark:text-gray-300 tabular-nums">+${shipping.toFixed(2)}</td>
                        </tr>
                      )}
                      {adj !== 0 && (
                        <tr className="bg-gray-50 dark:bg-gray-800">
                          <td colSpan={8} className="px-4 py-2 text-sm text-gray-500 dark:text-gray-400 text-right">Adjustments</td>
                          <td className="px-4 py-2 text-right text-sm text-gray-600 dark:text-gray-300 tabular-nums">{adj >= 0 ? "+" : ""}${adj.toFixed(2)}</td>
                        </tr>
                      )}
                    </>
                  )}
                  <tr className="border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
                    <td colSpan={8} className="px-4 py-3 text-sm font-medium text-gray-600 dark:text-gray-400 text-right">
                      Total
                    </td>
                    <td className="px-4 py-3 text-right font-semibold text-gray-800 dark:text-gray-100">
                      ${Number(invoice.total).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  </tr>
                </>
              );
            })()}
          </tfoot>
        </table>
        </div>
      </div>

      {/* Unlinked Items - Action Required */}
      {unlinkedItems.length > 0 && (
        <div className="mt-6 rounded-2xl border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/20 overflow-hidden">
          <div className="flex items-center gap-3 px-6 py-3 border-b border-amber-200 dark:border-amber-700 bg-amber-100/60 dark:bg-amber-900/20">
            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-amber-400 text-white text-xs font-bold shrink-0">!</span>
            <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-200">
              Unlinked Items — Action Required
              <span className="ml-1.5 font-normal text-amber-600 dark:text-amber-400">({unlinkedItems.length})</span>
            </h3>
            <div className="ml-auto flex items-center gap-3">
              {relinkAllResult?.ok && (
                <span className="text-xs text-green-700 dark:text-green-400">
                  {relinkAllResult.linkedCount}/{relinkAllResult.totalTargets} linked, {relinkAllResult.syncedCount} synced
                </span>
              )}
              {relinkAllResult?.ok === false && (
                <span className="text-xs text-red-600 dark:text-red-400">{relinkAllResult.error}</span>
              )}
              {invoice.status === "RECEIVED" && (
                <button
                  type="button"
                  onClick={() => {
                    const fd = new FormData();
                    fd.append("intent", "relinkAll");
                    relinkAllFetcher.submit(fd, { method: "post" });
                  }}
                  disabled={isRelinkingAll}
                  className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 transition-colors disabled:opacity-50"
                >
                  {isRelinkingAll ? (
                    <>
                      <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                      Re-linking…
                    </>
                  ) : "Re-link All"}
                </button>
              )}
            </div>
          </div>

          <div className="divide-y divide-amber-100 dark:divide-amber-800/40">
            {unlinkedItems.map((item) => {
              const isCreating =
                createProductFetcher.state !== "idle" &&
                Number(createProductFetcher.formData?.get("lineItemId")) === item.id;
              const isSkipping =
                skipFetcher.state !== "idle" &&
                Number(skipFetcher.formData?.get("lineItemId")) === item.id;
              const isLinking = linkFetcher.state !== "idle" && linkingItemId === item.id;
              const createFailed =
                createProductFetcher.state === "idle" &&
                createProductFetcher.data?.ok === false &&
                createProductFetcher.data.lineItemId === item.id;

              return (
                <div key={item.id}>
                  <div className="flex items-center gap-4 px-6 py-3">
                    {/* Item info */}
                    <div className="flex-1 min-w-0 grid grid-cols-4 gap-3 text-sm">
                      <div>
                        <p className="text-xs font-medium text-amber-600 dark:text-amber-400 uppercase tracking-wide mb-0.5">SKU</p>
                        <p className="font-mono text-gray-700 dark:text-gray-200 truncate">{item.sku || <span className="italic text-gray-400">—</span>}</p>
                      </div>
                      <div className="col-span-2">
                        <p className="text-xs font-medium text-amber-600 dark:text-amber-400 uppercase tracking-wide mb-0.5">Description</p>
                        <p className="text-gray-700 dark:text-gray-200 break-words">{item.description}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-amber-600 dark:text-amber-400 uppercase tracking-wide mb-0.5">Qty / Cost</p>
                        <p className="text-gray-700 dark:text-gray-200">{item.quantityOrdered} × ${Number(item.unitCost).toFixed(2)}</p>
                      </div>
                    </div>

                    {/* Action buttons */}
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          if (openSearchItemId === item.id) {
                            setOpenSearchItemId(null);
                            setSearchQuery("");
                          } else {
                            setOpenSearchItemId(item.id);
                            setSearchQuery(item.sku || item.description.split(" ").slice(0, 3).join(" "));
                          }
                        }}
                        disabled={isLinking}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 transition-colors disabled:opacity-50"
                      >
                        {isLinking ? "Linking…" : openSearchItemId === item.id ? "Close Search" : "Search Shopify"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const fd = new FormData();
                          fd.append("intent", "createSkeletonProduct");
                          fd.append("lineItemId", String(item.id));
                          createProductFetcher.submit(fd, { method: "post" });
                        }}
                        disabled={isCreating}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                      >
                        {isCreating ? "Creating…" : "Create Product"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (addVariantItemId === item.id) {
                            setAddVariantItemId(null);
                          } else {
                            openAddVariantPanel(item);
                          }
                        }}
                        disabled={isAddingVariant}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                      >
                        {addVariantItemId === item.id ? "Close" : "Add as Variant"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const fd = new FormData();
                          fd.append("intent", "skipItem");
                          fd.append("lineItemId", String(item.id));
                          skipFetcher.submit(fd, { method: "post" });
                        }}
                        disabled={isSkipping}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-gray-400 dark:text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                      >
                        {isSkipping ? "Skipping…" : "Skip"}
                      </button>
                    </div>
                  </div>

                  {/* Create product error */}
                  {createFailed && (
                    <p className="px-6 pb-2 text-xs text-red-600 dark:text-red-400">
                      {createProductFetcher.data?.error ?? "Product creation failed — check the failure log"}
                    </p>
                  )}

                  {/* Link error */}
                  {linkFetcher.state === "idle" && linkFetcher.data?.ok === false &&
                    linkFetcher.data.lineItemId === item.id && (
                    <p className="px-6 pb-2 text-xs text-red-600 dark:text-red-400">
                      {linkFetcher.data.error ?? "Link failed — try again"}
                    </p>
                  )}

                  {/* Inline Shopify search */}
                  {openSearchItemId === item.id && (
                    <div className="px-6 pb-4">
                      <div className="relative">
                        <input
                          autoFocus
                          type="text"
                          value={searchQuery}
                          onChange={(e) => {
                            const q = e.target.value;
                            setSearchQuery(q);
                            if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
                            if (q.length >= 2) {
                              searchDebounceRef.current = setTimeout(() => {
                                searchFetcher.load(`/api/shopify/products?q=${encodeURIComponent(q)}`);
                              }, 300);
                            }
                          }}
                          placeholder="Search by name or SKU…"
                          className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                        />
                        {searchFetcher.state === "loading" && (
                          <span className="absolute right-3 top-2 text-xs text-gray-400 pointer-events-none">Searching…</span>
                        )}
                      </div>
                      {searchFetcher.data !== undefined && searchQuery.length >= 2 && (
                        <div className="mt-1 border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden shadow-sm bg-white dark:bg-gray-900">
                          {searchFetcher.data.length === 0 ? (
                            <p className="px-3 py-2 text-xs text-gray-400">No results found</p>
                          ) : (
                            <div className="max-h-52 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700">
                              {searchFetcher.data.map((result) => (
                                <button
                                  key={result.variantId}
                                  type="button"
                                  onClick={() => handleSelectVariant(item.id, result)}
                                  className="w-full text-left px-3 py-2 text-xs hover:bg-indigo-50 dark:hover:bg-indigo-950/30 transition-colors"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="min-w-0">
                                      <span className="font-medium text-gray-800 dark:text-gray-100">{result.productTitle}</span>
                                      {result.variantTitle && result.variantTitle !== "Default Title" && (
                                        <span className="text-gray-500 dark:text-gray-400 ml-1">— {result.variantTitle}</span>
                                      )}
                                      {result.sku && (
                                        <span className="font-mono text-gray-400 dark:text-gray-500 ml-1.5">({result.sku})</span>
                                      )}
                                    </div>
                                    {result.inventoryQty !== null && (
                                      <span className={`shrink-0 tabular-nums ${result.inventoryQty === 0 ? "text-red-500" : "text-gray-400 dark:text-gray-500"}`}>
                                        {result.inventoryQty} in stock
                                      </span>
                                    )}
                                  </div>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Add as variant to existing product */}
                  {addVariantItemId === item.id && (
                    <div className="px-6 pb-4 space-y-3">
                      {!variantSelectedProduct ? (
                        <div className="relative">
                          <input
                            autoFocus
                            type="text"
                            value={variantProductQuery}
                            onChange={(e) => {
                              const q = e.target.value;
                              setVariantProductQuery(q);
                              if (variantSearchDebounceRef.current) clearTimeout(variantSearchDebounceRef.current);
                              if (q.length >= 2) {
                                variantSearchDebounceRef.current = setTimeout(() => {
                                  variantProductSearchFetcher.load(`/api/shopify/products?q=${encodeURIComponent(q)}`);
                                }, 300);
                              }
                            }}
                            placeholder="Search for the parent product…"
                            className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                          />
                          {variantProductSearchFetcher.state === "loading" && (
                            <span className="absolute right-3 top-2 text-xs text-gray-400 pointer-events-none">Searching…</span>
                          )}
                          {variantProductSearchFetcher.data !== undefined && variantProductQuery.length >= 2 && (
                            <div className="mt-1 border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden shadow-sm bg-white dark:bg-gray-900">
                              {variantGroupedProducts.length === 0 ? (
                                <p className="px-3 py-2 text-xs text-gray-400">No products found</p>
                              ) : (
                                <div className="max-h-52 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700">
                                  {variantGroupedProducts.map((p) => (
                                    <button
                                      key={p.productId}
                                      type="button"
                                      onClick={() => selectVariantProduct(p)}
                                      className="w-full text-left px-3 py-2 text-xs hover:bg-indigo-50 dark:hover:bg-indigo-950/30 transition-colors"
                                    >
                                      <span className="font-medium text-gray-800 dark:text-gray-100">{p.productTitle}</span>
                                      {p.vendor && <span className="text-gray-400 dark:text-gray-500 ml-1.5">({p.vendor})</span>}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/20 p-4 space-y-3">
                          <div className="flex items-center justify-between">
                            <p className="text-xs font-semibold text-gray-700 dark:text-gray-200">
                              Adding variant to <span className="font-normal">{variantSelectedProduct.productTitle}</span>
                            </p>
                            <button
                              type="button"
                              onClick={() => setVariantSelectedProduct(null)}
                              className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
                            >
                              Change product
                            </button>
                          </div>

                          {variantSelectedProduct.productOptions.length > 0 && (
                            <div className={`grid gap-3 ${variantSelectedProduct.productOptions.length === 1 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-2 sm:grid-cols-3"}`}>
                              {variantSelectedProduct.productOptions.map((opt) => (
                                <div key={opt.id}>
                                  <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">{opt.name}</label>
                                  <input
                                    type="text"
                                    list={`add-variant-opt-${opt.id}-list`}
                                    value={variantOptionValues[opt.name] ?? ""}
                                    onChange={(e) => setVariantOptionValues((prev) => ({ ...prev, [opt.name]: e.target.value }))}
                                    placeholder={`e.g. ${opt.values[0] ?? opt.name}`}
                                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                                  />
                                  <datalist id={`add-variant-opt-${opt.id}-list`}>
                                    {opt.values.map((v) => <option key={v} value={v} />)}
                                  </datalist>
                                </div>
                              ))}
                            </div>
                          )}

                          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                            <div>
                              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">SKU</label>
                              <input
                                type="text"
                                value={variantSku}
                                onChange={(e) => setVariantSku(e.target.value)}
                                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Cost</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={variantCost}
                                onChange={(e) => setVariantCost(e.target.value)}
                                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
                                MSRP <span className="text-red-500">*</span>
                              </label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={variantPrice}
                                onChange={(e) => setVariantPrice(e.target.value)}
                                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Barcode</label>
                              <input
                                type="text"
                                value={variantBarcode}
                                onChange={(e) => setVariantBarcode(e.target.value)}
                                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-gray-800 dark:text-gray-100"
                              />
                            </div>
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Image (optional)</label>
                            <input
                              ref={variantImageRef}
                              type="file"
                              accept="image/*"
                              className="text-xs text-gray-600 dark:text-gray-300"
                            />
                          </div>

                          <div className="flex items-center gap-3 pt-1">
                            <button
                              type="button"
                              onClick={() => submitAddVariant(item.id)}
                              disabled={isAddingVariant || !variantPrice}
                              className="text-xs font-medium px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 transition-colors disabled:opacity-50"
                            >
                              {isAddingVariant ? "Saving…" : "Add Variant"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setAddVariantItemId(null)}
                              className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
                            >
                              Cancel
                            </button>
                            {addVariantFetcher.state === "idle" && addVariantFetcher.data?.ok === false &&
                              addVariantFetcher.data.lineItemId === item.id && (
                              <span className="text-xs text-red-600 dark:text-red-400">{addVariantFetcher.data.error ?? "Add variant failed"}</span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Partially Linked Items - matched a variant but missing inventoryItemId */}
      {partiallyLinkedItems.length > 0 && (
        <div className="mt-6 rounded-2xl border border-blue-200 dark:border-blue-700 bg-blue-50 dark:bg-blue-950/20 overflow-hidden">
          <div className="flex items-center gap-3 px-6 py-3 border-b border-blue-200 dark:border-blue-700 bg-blue-100/60 dark:bg-blue-900/20">
            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-400 text-white text-xs font-bold shrink-0">i</span>
            <h3 className="text-sm font-semibold text-blue-900 dark:text-blue-200">
              Partially Linked Items — Missing Inventory Link
              <span className="ml-1.5 font-normal text-blue-600 dark:text-blue-400">({partiallyLinkedItems.length})</span>
            </h3>
          </div>

          <div className="divide-y divide-blue-100 dark:divide-blue-800/40">
            {partiallyLinkedItems.map((item) => {
              const isResolving =
                resolveLinkFetcher.state !== "idle" &&
                Number(resolveLinkFetcher.formData?.get("lineItemId")) === item.id;
              const resolveFailed =
                resolveLinkFetcher.state === "idle" &&
                resolveLinkFetcher.data?.ok === false &&
                resolveLinkFetcher.data.lineItemId === item.id;

              return (
                <div key={item.id}>
                  <div className="flex items-center gap-4 px-6 py-3">
                    <div className="flex-1 min-w-0 grid grid-cols-4 gap-3 text-sm">
                      <div>
                        <p className="text-xs font-medium text-blue-600 dark:text-blue-400 uppercase tracking-wide mb-0.5">SKU</p>
                        <p className="font-mono text-gray-700 dark:text-gray-200 truncate">{item.sku || <span className="italic text-gray-400">—</span>}</p>
                      </div>
                      <div className="col-span-2">
                        <p className="text-xs font-medium text-blue-600 dark:text-blue-400 uppercase tracking-wide mb-0.5">Description</p>
                        <p className="text-gray-700 dark:text-gray-200 truncate">{item.description}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-blue-600 dark:text-blue-400 uppercase tracking-wide mb-0.5">Matched Product</p>
                        <p className="text-gray-700 dark:text-gray-200 truncate">{item.shopifyProductTitle || "—"}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          const fd = new FormData();
                          fd.append("intent", "resolveLink");
                          fd.append("lineItemId", String(item.id));
                          resolveLinkFetcher.submit(fd, { method: "post" });
                        }}
                        disabled={isResolving}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-colors disabled:opacity-50"
                      >
                        {isResolving ? "Resolving…" : "Resolve"}
                      </button>
                    </div>
                  </div>

                  {resolveFailed && (
                    <p className="px-6 pb-2 text-xs text-red-600 dark:text-red-400">
                      {resolveLinkFetcher.data?.error ?? "Resolve failed — try again"}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Reverse Inventory Adjustment */}
      {invoice.status === "RECEIVED" && linkedItems.length > 0 && (
        <div className="mt-6">
          <button
            type="button"
            onClick={() => setShowReversePanel((v) => !v)}
            className="flex items-center gap-2 text-sm font-medium text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300 transition-colors"
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
              <path fillRule="evenodd" d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z" clipRule="evenodd" />
            </svg>
            {showReversePanel ? "Hide" : "Reverse Inventory Adjustment"}
          </button>

          {showReversePanel && (
            <div className="mt-3 rounded-2xl border border-red-200 dark:border-red-800 bg-white dark:bg-gray-900 overflow-hidden shadow-sm">
              <div className="px-6 py-4 border-b border-red-200 dark:border-red-700 bg-red-50 dark:bg-red-950/20">
                <p className="text-sm font-semibold text-red-800 dark:text-red-200 mb-1">Reverse Inventory Adjustment</p>
                <p className="text-xs text-red-700 dark:text-red-300">
                  Subtracts the specified quantity from Shopify inventory for each item. Set quantity to 0 to skip an item.
                  Each reversal is idempotent — re-applying the same quantities will not double-subtract.
                </p>
              </div>

              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
                    <th className="text-left px-6 py-3 font-medium text-gray-600 dark:text-gray-400">SKU</th>
                    <th className="text-left px-6 py-3 font-medium text-gray-600 dark:text-gray-400">Description</th>
                    <th className="text-right px-6 py-3 font-medium text-gray-600 dark:text-gray-400">Qty Received</th>
                    <th className="text-right px-6 py-3 font-medium text-gray-600 dark:text-gray-400 w-36">Qty to Reverse</th>
                  </tr>
                </thead>
                <tbody>
                  {linkedItems.map((item, i) => (
                    <tr key={item.id} className={i < linkedItems.length - 1 ? "border-b border-gray-100 dark:border-gray-700" : ""}>
                      <td className="px-6 py-3 font-mono text-gray-700 dark:text-gray-200">{item.sku || <span className="italic text-gray-400">—</span>}</td>
                      <td className="px-6 py-3 text-gray-600 dark:text-gray-300">{item.description}</td>
                      <td className="px-6 py-3 text-right text-gray-700 dark:text-gray-200 tabular-nums">
                        {item.quantityReceived ?? item.quantityOrdered}
                      </td>
                      <td className="px-6 py-3 text-right">
                        <input
                          type="number"
                          min="0"
                          value={reverseQtys[item.id] ?? "0"}
                          onChange={(e) =>
                            setReverseQtys((prev) => ({ ...prev, [item.id]: e.target.value }))
                          }
                          className="w-24 text-right border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-red-300 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="px-6 py-4 border-t border-gray-200 dark:border-gray-700 flex items-center gap-4">
                <button
                  type="button"
                  onClick={handleApplyReversals}
                  disabled={isReversing}
                  className="flex items-center gap-2 bg-red-600 hover:bg-red-700 disabled:bg-gray-300 dark:disabled:bg-gray-700 text-white text-sm font-medium rounded-lg px-4 py-2 transition-colors"
                >
                  {isReversing ? (
                    <>
                      <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                      Applying…
                    </>
                  ) : "Apply Reversals"}
                </button>
                {reverseResult?.ok && (
                  <span className="text-sm text-green-600 dark:text-green-400 font-medium">
                    {reverseResult.reversedCount} item{reverseResult.reversedCount !== 1 ? "s" : ""} reversed
                    {reverseResult.errors && reverseResult.errors.length > 0 && (
                      <span className="text-red-500 dark:text-red-400 ml-2">
                        ({reverseResult.errors.length} failed: {reverseResult.errors.join(", ")})
                      </span>
                    )}
                  </span>
                )}
                {reverseResult?.ok === false && (
                  <span className="text-sm text-red-500 dark:text-red-400">{reverseResult.error}</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </main>
  );
}
