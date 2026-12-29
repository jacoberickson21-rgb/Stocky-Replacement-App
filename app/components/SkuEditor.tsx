import { useEffect } from "react";
import type React from "react";
import { useFetcher } from "react-router";

type SkuCheckResult = { sku: string; conflict: string | null };

// Inline SKU editor for a line item. Editing the SKU never touches the line's
// Shopify link. For linked lines, an opt-in "Also update SKU in Shopify" checkbox
// appears once the SKU differs from Shopify's; it's disabled (and unticked) when the
// SKU is blank, belongs to another variant in ProductCache, or duplicates another line.
export function SkuEditor({
  sku,
  onChange,
  variantId,
  originalSku,
  pushToShopify,
  onPushChange,
  duplicateOnInvoice,
  invoiceId,
  lineItemId,
  savedSku,
  variant = "default",
}: {
  // Shopify variants can have no SKU (null), so every SKU prop tolerates null/undefined
  sku: string | null | undefined;
  onChange: (value: string) => void;
  variantId: string | null;
  // The SKU the line started with (Shopify's SKU for linked lines)
  originalSku: string | null | undefined;
  pushToShopify: boolean;
  onPushChange: (checked: boolean) => void;
  duplicateOnInvoice: boolean;
  invoiceId?: number;
  lineItemId?: number;
  // Baseline for the "can't blank a linked SKU" rule; defaults to originalSku
  savedSku?: string | null;
  // "chip": compact SKU chip input for the Edit Invoice grid. Returns the input and the
  // messages as two siblings so the caller's grid can place them (chip | text column).
  variant?: "default" | "chip";
}) {
  const linked = !!variantId;
  const skuValue = sku ?? "";
  const trimmed = skuValue.trim();
  const changed = trimmed !== (originalSku ?? "").trim();
  const blankBaseline = (savedSku ?? originalSku ?? "").trim();
  const blankOnLinked = linked && trimmed === "" && blankBaseline !== "";

  const checkFetcher = useFetcher<SkuCheckResult>();
  useEffect(() => {
    if (!trimmed || !changed) return;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ sku: trimmed });
      if (variantId) params.set("variantId", variantId);
      if (invoiceId != null) params.set("invoiceId", String(invoiceId));
      if (lineItemId != null) params.set("lineItemId", String(lineItemId));
      checkFetcher.load(`/api/sku-check?${params}`);
    }, 400);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmed, changed, variantId, invoiceId, lineItemId]);

  const variantConflict =
    changed && trimmed && checkFetcher.data && checkFetcher.data.sku === trimmed ? checkFetcher.data.conflict : null;
  const checking = changed && !!trimmed && (checkFetcher.state !== "idle" || checkFetcher.data?.sku !== trimmed);
  const blocked = blankOnLinked || duplicateOnInvoice || !!variantConflict;
  const canPush = linked && changed && !blocked && !checking;

  // Untick the box if the SKU becomes blocked or reverts to Shopify's
  useEffect(() => {
    if (pushToShopify && linked && (blocked || !changed)) onPushChange(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pushToShopify, linked, blocked, changed]);

  const invalid = blankOnLinked || duplicateOnInvoice || !!variantConflict;

  const onInputChange = (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value);
  const onInputBlur = (e: React.FocusEvent<HTMLInputElement>) => { if (e.target.value !== e.target.value.trim()) onChange(e.target.value.trim()); };

  const messages = (
    <>
      {blankOnLinked && (
        <p className="mt-0.5 text-[11px] leading-tight text-red-600 dark:text-red-400">SKU can't be blank on a linked line (was "{blankBaseline}").</p>
      )}
      {duplicateOnInvoice && !blankOnLinked && (
        <p className="mt-0.5 text-[11px] leading-tight text-amber-700 dark:text-amber-400">Same SKU as another line on this invoice.</p>
      )}
      {variantConflict && (
        <p className="mt-0.5 text-[11px] leading-tight text-amber-700 dark:text-amber-400">{variantConflict}.</p>
      )}
      {linked && changed && (
        <label className={`mt-1 flex items-start gap-1 ${canPush ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}>
          <input
            type="checkbox"
            checked={pushToShopify && canPush}
            disabled={!canPush}
            onChange={(e) => onPushChange(e.target.checked)}
            className="mt-0.5 h-3 w-3 shrink-0 rounded border-gray-300 dark:border-gray-600 text-indigo-600 focus:ring-indigo-500"
          />
          <span className="text-[11px] leading-tight text-gray-500 dark:text-gray-400">
            Also update SKU in Shopify{checking ? " (checking…)" : ""}
          </span>
        </label>
      )}
    </>
  );

  if (variant === "chip") {
    // Fixed 68x26 chip: shrink the font (min 10.5px) for longer SKUs instead of widening
    const len = skuValue.length;
    const fontSize = len <= 6 ? 11.5 : len === 7 ? 11 : 10.5;
    const hasMessages = blankOnLinked || duplicateOnInvoice || !!variantConflict || (linked && changed);
    return (
      <>
        <input
          type="text"
          value={skuValue}
          onChange={onInputChange}
          onBlur={onInputBlur}
          placeholder="SKU"
          aria-label="SKU"
          title={skuValue || undefined}
          aria-invalid={invalid || undefined}
          className={`ie-sku-chip${len > 9 ? " ie-sku-chip--long" : ""}`}
          style={{ fontSize }}
        />
        {hasMessages && <div className="ie-sku-msgs">{messages}</div>}
      </>
    );
  }

  return (
    <div className="mt-0.5">
      <input
        type="text"
        value={skuValue}
        onChange={onInputChange}
        onBlur={onInputBlur}
        placeholder="SKU"
        aria-invalid={invalid || undefined}
        className={`w-full font-mono text-xs border rounded px-1.5 py-0.5 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-indigo-500 ${invalid ? "border-amber-400 dark:border-amber-500" : "border-gray-300 dark:border-gray-600"}`}
      />
      {messages}
    </div>
  );
}

// Lower-cased trimmed SKUs that appear on more than one line (ignoring blanks and
// lines that link to the same Shopify variant).
export function duplicateSkuLineKeys(lines: { key: string; sku: string | null | undefined; variantId: string | null }[]): Set<string> {
  const byKey = new Map<string, { key: string; variantId: string | null }[]>();
  for (const l of lines) {
    const k = (l.sku ?? "").trim().toLowerCase();
    if (!k) continue;
    const arr = byKey.get(k) ?? [];
    arr.push({ key: l.key, variantId: l.variantId });
    byKey.set(k, arr);
  }
  const dupLineKeys = new Set<string>();
  for (const arr of byKey.values()) {
    if (arr.length < 2) continue;
    const variants = new Set(arr.map((a) => a.variantId ?? `unlinked:${a.key}`));
    if (variants.size < 2) continue;
    for (const a of arr) dupLineKeys.add(a.key);
  }
  return dupLineKeys;
}
