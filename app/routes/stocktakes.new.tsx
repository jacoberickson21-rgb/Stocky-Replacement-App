import { Form, Link, data, redirect, useActionData, useFetcher, useNavigation, useSubmit } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardList, Download, FileSpreadsheet, ScanLine, SlidersHorizontal, Upload } from "lucide-react";
import type { Route } from "./+types/stocktakes.new";
import { requireUserId } from "../session.server";
import { logFailure } from "../services/failure-log.server";
import { EMPTY_SCOPE, type StocktakeScope } from "../utils/stocktake-scope";
import {
  CSV_SCOPE_MAX_ROWS,
  EMPTY_CSV_SELECTION,
  buildUnmatchedCsv,
  resolveCsvScope,
  visibleCsvVariants,
  type CsvMatchResult,
  type CsvScopeSelection,
} from "../utils/stocktake-csv";
import { CsvScopeError, matchScopeCsv } from "../services/stocktake-csv.server";
import {
  CsvScopeChangedError,
  StocktakeStartError,
  getScopeFilterOptions,
  getScopePreview,
  parseScope,
  startCsvScopedStocktake,
  startFreeScanStocktake,
  startScopedStocktake,
  type ScopePreview,
  type ScopePreviewRow,
} from "../services/stocktake.server";

const MAX_CSV_BYTES = 10 * 1024 * 1024;
const CSV_PAGE_SIZE = 50;

export async function loader({ request }: Route.LoaderArgs) {
  await requireUserId(request);
  return { options: await getScopeFilterOptions() };
}

// Preview and CSV match requests are fetcher POSTs — don't re-run the
// (relatively heavy) filter-options loader after each one.
export function shouldRevalidate({ formData, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  const intent = formData?.get("intent");
  if (intent === "preview" || intent === "csvMatch") return false;
  return defaultShouldRevalidate;
}

type ActionResult = {
  preview?: ScopePreview;
  csvMatch?: CsvMatchResult;
  csvError?: string;
  error?: string;
};

function parseScopeField(raw: FormDataEntryValue | null): StocktakeScope {
  try {
    return parseScope(JSON.parse(String(raw ?? "{}")));
  } catch {
    return parseScope({});
  }
}

function parseCsvSelection(raw: FormDataEntryValue | null): CsvScopeSelection {
  try {
    const o = JSON.parse(String(raw ?? "{}")) as Record<string, unknown>;
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return {
      includeAllVariants: o.includeAllVariants === true,
      excludedVariantIds: ids(o.excludedVariantIds),
      excludedProductIds: ids(o.excludedProductIds),
    };
  } catch {
    return EMPTY_CSV_SELECTION;
  }
}

async function readCsvFile(entry: FormDataEntryValue | null): Promise<{ fileName: string; text: string }> {
  if (!(entry instanceof File) || entry.size === 0) throw new CsvScopeError("Choose a CSV file to upload.");
  if (entry.size > MAX_CSV_BYTES) throw new CsvScopeError("That file is over 10 MB. Check it's the right CSV.");
  return { fileName: entry.name || "upload.csv", text: await entry.text() };
}

export async function action({ request }: Route.ActionArgs) {
  const userId = await requireUserId(request);
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "preview") {
    const scope = parseScopeField(form.get("scope"));
    const page = parseInt(String(form.get("page") ?? "1")) || 1;
    const result: ActionResult = { preview: await getScopePreview(scope, page) };
    return result;
  }

  // Read-only: parses the file and matches it against ProductCache.
  if (intent === "csvMatch") {
    try {
      const { fileName, text } = await readCsvFile(form.get("csvFile"));
      const result: ActionResult = { csvMatch: await matchScopeCsv(fileName, text) };
      return result;
    } catch (err) {
      if (err instanceof CsvScopeError) return data<ActionResult>({ csvError: err.message }, { status: 400 });
      const msg = err instanceof Error ? err.message : String(err);
      await logFailure("STOCKTAKE_CSV_MATCH", "CSV scope upload", msg);
      return data<ActionResult>({ csvError: "Could not read the CSV. The error has been logged." }, { status: 500 });
    }
  }

  if (intent === "start") {
    const mode = form.get("mode");
    const name = String(form.get("name") ?? "").trim();
    const notes = String(form.get("notes") ?? "").trim() || null;
    if (!name) return data<ActionResult>({ error: "Give the stocktake a name." }, { status: 400 });

    let csvForRematch: { fileName: string; text: string } | null = null;
    try {
      let id: number;
      if (mode === "FREE_SCAN") {
        id = await startFreeScanStocktake({ name, notes, userId });
      } else if (form.get("scopeSource") === "CSV") {
        csvForRematch = await readCsvFile(form.get("csvFile"));
        id = await startCsvScopedStocktake({
          name,
          notes,
          userId,
          fileName: csvForRematch.fileName,
          csvText: csvForRematch.text,
          selection: parseCsvSelection(form.get("csvSelection")),
          previewVariantCount: parseInt(String(form.get("previewVariantCount") ?? "")) || 0,
        });
      } else {
        id = await startScopedStocktake({ name, notes, userId, scope: parseScopeField(form.get("scope")) });
      }
      return redirect(`/stocktakes/${id}`);
    } catch (err) {
      if (err instanceof CsvScopeChangedError && csvForRematch) {
        // Hand back the fresh match so staff review what Start would now use.
        const csvMatch = await matchScopeCsv(csvForRematch.fileName, csvForRematch.text).catch(() => undefined);
        return data<ActionResult>({ error: err.message, csvMatch }, { status: 409 });
      }
      if (err instanceof StocktakeStartError || err instanceof CsvScopeError) {
        return data<ActionResult>({ error: err.message }, { status: 400 });
      }
      const msg = err instanceof Error ? err.message : String(err);
      await logFailure("STOCKTAKE_START", name, msg);
      return data<ActionResult>({ error: "Could not start the stocktake. The error has been logged." }, { status: 500 });
    }
  }

  return data<ActionResult>({ error: "Unknown action." }, { status: 400 });
}

const inputCls =
  "text-sm border border-gray-200 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500";

const money = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: "USD" });

function todayLabel() {
  return new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

type PreviewRow = ScopePreviewRow & { referenceQty?: number | null; fromCsv?: boolean };

export default function NewStocktakePage({ loaderData }: Route.ComponentProps) {
  const { options } = loaderData;
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const starting = navigation.state === "submitting" && navigation.formData?.get("intent") === "start";

  const [mode, setMode] = useState<"SCOPED" | "FREE_SCAN">("SCOPED");
  const [scopeSource, setScopeSource] = useState<"FILTERS" | "CSV">("FILTERS");
  const [name, setName] = useState(`Stocktake ${todayLabel()}`);
  const [notes, setNotes] = useState("");
  const [scope, setScope] = useState<StocktakeScope>(EMPTY_SCOPE);
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(1);

  const previewFetcher = useFetcher<typeof action>();
  const preview = previewFetcher.data?.preview;
  const loadingPreview = previewFetcher.state !== "idle";

  // ── CSV scope state ──
  const csvFetcher = useFetcher<typeof action>();
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [csvResult, setCsvResult] = useState<CsvMatchResult | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
  const [csvSel, setCsvSel] = useState<CsvScopeSelection>(EMPTY_CSV_SELECTION);
  const [csvPage, setCsvPage] = useState(1);
  const csvLoading = csvFetcher.state !== "idle";
  const fileInputRef = useRef<HTMLInputElement>(null);

  function applyCsvResult(result: CsvMatchResult) {
    setCsvResult(result);
    setCsvError(null);
    setCsvSel(EMPTY_CSV_SELECTION);
    setCsvPage(1);
  }

  useEffect(() => {
    const d = csvFetcher.data;
    if (!d || csvFetcher.state !== "idle") return;
    if (d.csvMatch) applyCsvResult(d.csvMatch);
    else if (d.csvError) {
      setCsvResult(null);
      setCsvError(d.csvError);
    }
  }, [csvFetcher.data, csvFetcher.state]);

  // Start found the CSV now matches differently: show the fresh match.
  useEffect(() => {
    if (actionData?.csvMatch) applyCsvResult(actionData.csvMatch);
  }, [actionData]);

  function handleCsvFile(file: File | null) {
    setCsvFile(file);
    setCsvResult(null);
    setCsvError(null);
    if (!file) return;
    const fd = new FormData();
    fd.set("intent", "csvMatch");
    fd.set("csvFile", file);
    csvFetcher.submit(fd, { method: "post", encType: "multipart/form-data" });
  }

  function clearCsv() {
    setCsvFile(null);
    setCsvResult(null);
    setCsvError(null);
    setCsvSel(EMPTY_CSV_SELECTION);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  const csvVisible = useMemo(
    () => (csvResult ? visibleCsvVariants(csvResult.variants, csvSel.includeAllVariants) : []),
    [csvResult, csvSel.includeAllVariants]
  );
  const csvFinal = useMemo(() => (csvResult ? resolveCsvScope(csvResult.variants, csvSel) : []), [csvResult, csvSel]);
  const csvTotals = useMemo(() => {
    let units = 0;
    let costValue = 0;
    let missingCost = 0;
    const products = new Set<string>();
    for (const v of csvFinal) {
      units += v.currentInventory;
      products.add(v.productId);
      if (v.cost == null) missingCost++;
      else costValue += v.cost * v.currentInventory;
    }
    return { variants: csvFinal.length, products: products.size, units, costValue: Math.round(costValue * 100) / 100, missingCost };
  }, [csvFinal]);
  const csvTotalPages = Math.max(1, Math.ceil(csvVisible.length / CSV_PAGE_SIZE));
  const csvSafePage = Math.min(csvPage, csvTotalPages);
  const csvRows: PreviewRow[] = useMemo(() => {
    const exV = new Set(csvSel.excludedVariantIds);
    const exP = new Set(csvSel.excludedProductIds);
    return csvVisible
      .slice((csvSafePage - 1) * CSV_PAGE_SIZE, csvSafePage * CSV_PAGE_SIZE)
      .map((v) => ({ ...v, excluded: exV.has(v.variantId) || exP.has(v.productId) }));
  }, [csvVisible, csvSafePage, csvSel.excludedVariantIds, csvSel.excludedProductIds]);

  // Debounce the name/SKU search box into the scope.
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function handleSearch(val: string) {
    setSearchText(val);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setScope((s) => ({ ...s, q: val.trim() }));
      setPage(1);
    }, 350);
  }

  useEffect(() => {
    if (mode !== "SCOPED" || scopeSource !== "FILTERS") return;
    previewFetcher.submit(
      { intent: "preview", scope: JSON.stringify(scope), page: String(page) },
      { method: "post" }
    );
  }, [scope, page, mode, scopeSource]); // eslint-disable-line react-hooks/exhaustive-deps

  function setFilter<K extends keyof StocktakeScope>(key: K, value: StocktakeScope[K]) {
    setScope((s) => ({ ...s, [key]: value }));
    setPage(1);
  }

  const toggleIn = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  function toggleVariant(variantId: string) {
    if (scopeSource === "CSV") setCsvSel((s) => ({ ...s, excludedVariantIds: toggleIn(s.excludedVariantIds, variantId) }));
    else setScope((s) => ({ ...s, excludedVariantIds: toggleIn(s.excludedVariantIds, variantId) }));
  }

  function toggleProduct(productId: string) {
    if (scopeSource === "CSV") setCsvSel((s) => ({ ...s, excludedProductIds: toggleIn(s.excludedProductIds, productId) }));
    else setScope((s) => ({ ...s, excludedProductIds: toggleIn(s.excludedProductIds, productId) }));
  }

  function clearExclusions() {
    if (scopeSource === "CSV") setCsvSel((s) => ({ ...s, excludedVariantIds: [], excludedProductIds: [] }));
    else setScope((s) => ({ ...s, excludedVariantIds: [], excludedProductIds: [] }));
  }

  const usingCsv = mode === "SCOPED" && scopeSource === "CSV";
  const exclusions = usingCsv ? csvSel : scope;
  const removedCount = exclusions.excludedVariantIds.length + exclusions.excludedProductIds.length;
  const totals = usingCsv ? (csvResult ? csvTotals : null) : preview?.totals ?? null;
  const loadingTotals = usingCsv ? csvLoading : loadingPreview;

  const canStart =
    mode === "FREE_SCAN" ||
    (usingCsv
      ? csvFile != null && csvResult != null && csvFinal.length > 0 && !csvLoading
      : preview != null && preview.totals.variants > 0 && !loadingPreview);

  // CSV starts re-send the file so the server re-matches it itself.
  function handleStartSubmit(e: React.FormEvent<HTMLFormElement>) {
    if (!usingCsv) return;
    e.preventDefault();
    if (!csvFile) return;
    const fd = new FormData(e.currentTarget);
    fd.set("csvFile", csvFile);
    submit(fd, { method: "post", encType: "multipart/form-data" });
  }

  return (
    <main className="p-8 max-w-6xl mx-auto">
      <div className="flex items-center gap-3 mb-6">
        <Link to="/stocktakes" className="text-sm text-indigo-600 dark:text-indigo-400 hover:underline">← Stocktakes</Link>
        <h2 className="text-xl font-semibold text-gray-800 dark:text-gray-100">New stocktake</h2>
      </div>

      {/* Mode */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
        <ModeCard
          active={mode === "SCOPED"}
          onClick={() => setMode("SCOPED")}
          icon={<ClipboardList size={20} />}
          title="Scoped count"
          body="Pick a set of products with filters or a CSV. Expected quantities are snapshotted live from Shopify when you start."
        />
        <ModeCard
          active={mode === "FREE_SCAN"}
          onClick={() => setMode("FREE_SCAN")}
          icon={<ScanLine size={20} />}
          title="Free scan"
          body="No preloaded list. Each scanned item is added on the fly with its live Shopify quantity. Only scanned items are ever adjusted."
        />
      </div>

      {/* Name + notes */}
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-5 mb-6 grid grid-cols-1 md:grid-cols-2 gap-4">
        <label className="block">
          <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} className={`${inputCls} w-full`} />
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Notes (optional)</span>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} className={`${inputCls} w-full`} />
        </label>
      </div>

      {mode === "SCOPED" && (
        <>
          {/* Scope source */}
          <div className="inline-flex rounded-lg border border-gray-200 dark:border-gray-700 p-1 mb-4 bg-white dark:bg-gray-900">
            {([
              ["FILTERS", "Filters", <SlidersHorizontal key="f" size={14} />],
              ["CSV", "Upload CSV", <FileSpreadsheet key="c" size={14} />],
            ] as const).map(([value, label, icon]) => (
              <button
                key={value}
                type="button"
                onClick={() => setScopeSource(value)}
                className={`flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-md ${
                  scopeSource === value
                    ? "bg-indigo-600 text-white"
                    : "text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
                }`}
              >
                {icon}
                {label}
              </button>
            ))}
          </div>

          {scopeSource === "FILTERS" ? (
            <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-5 mb-4">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <FilterSelect label="Vendor" value={scope.vendor} onChange={(v) => setFilter("vendor", v)} options={options.vendors} />
                <FilterSelect label="Product type" value={scope.productType} onChange={(v) => setFilter("productType", v)} options={options.productTypes} />
                <label className="block">
                  <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Tag</span>
                  <input
                    list="stocktake-tags"
                    value={scope.tag}
                    onChange={(e) => setFilter("tag", e.target.value)}
                    placeholder="Any tag"
                    className={`${inputCls} w-full`}
                  />
                  <datalist id="stocktake-tags">
                    {options.tags.map((t) => <option key={t} value={t} />)}
                  </datalist>
                </label>
                <FilterSelect label="Status" value={scope.status} onChange={(v) => setFilter("status", v)} options={options.statuses} />
                <label className="block">
                  <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Stock level</span>
                  <select value={scope.stock} onChange={(e) => setFilter("stock", e.target.value as StocktakeScope["stock"])} className={`${inputCls} w-full`}>
                    <option value="all">All</option>
                    <option value="in_stock">In stock</option>
                    <option value="zero_or_negative">Zero or negative</option>
                  </select>
                </label>
                <label className="block">
                  <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Barcode</span>
                  <select value={scope.barcode} onChange={(e) => setFilter("barcode", e.target.value as StocktakeScope["barcode"])} className={`${inputCls} w-full`}>
                    <option value="all">All</option>
                    <option value="has">Has barcode</option>
                    <option value="missing">Missing barcode</option>
                  </select>
                </label>
                <label className="block col-span-2">
                  <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Name / SKU / barcode search</span>
                  <input value={searchText} onChange={(e) => handleSearch(e.target.value)} placeholder="Search…" className={`${inputCls} w-full`} />
                </label>
              </div>
              <p className="mt-3 text-xs text-gray-400 dark:text-gray-500">
                Only variants with inventory tracking turned on are included.
              </p>
            </div>
          ) : (
            <CsvUploadPanel
              file={csvFile}
              loading={csvLoading}
              error={csvError}
              result={csvResult}
              inputRef={fileInputRef}
              onFile={handleCsvFile}
              onClear={clearCsv}
              includeAllVariants={csvSel.includeAllVariants}
              onToggleIncludeAll={(on) => {
                setCsvSel((s) => ({ ...s, includeAllVariants: on }));
                setCsvPage(1);
              }}
            />
          )}

          {(!usingCsv || csvResult) && (
            <>
              {/* Totals */}
              <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 px-5 py-4 mb-4">
                <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
                  <Stat label="Variants to count" value={totals ? totals.variants.toLocaleString() : "—"} />
                  <Stat label="Products" value={totals ? totals.products.toLocaleString() : "—"} />
                  <Stat label="Units on hand (available)" value={totals ? totals.units.toLocaleString() : "—"} />
                  <Stat label="Cost value" value={totals ? money(totals.costValue) : "—"} />
                  {loadingTotals && <span className="text-xs text-gray-400">Updating…</span>}
                </div>
                <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">
                  Totals are as of last sync
                  {options.lastSyncAt ? ` (${new Date(options.lastSyncAt).toLocaleString()})` : ""}. Expected quantities are re-read live from Shopify when you start.
                  {totals && totals.missingCost > 0 && ` ${totals.missingCost.toLocaleString()} variants have no cost and are excluded from the cost value.`}
                  {usingCsv && " The CSV quantity is for reference only. It is never used as a count."}
                </p>
                {removedCount > 0 && (
                  <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                    Removed from scope: {exclusions.excludedProductIds.length} product{exclusions.excludedProductIds.length === 1 ? "" : "s"}, {exclusions.excludedVariantIds.length} variant{exclusions.excludedVariantIds.length === 1 ? "" : "s"}.{" "}
                    <button type="button" onClick={clearExclusions} className="underline">Restore all</button>
                  </p>
                )}
              </div>

              {/* Preview table */}
              <PreviewTable
                rows={usingCsv ? csvRows : preview?.rows ?? []}
                loading={usingCsv ? false : loadingPreview && !preview}
                excludedProductIds={exclusions.excludedProductIds}
                onToggleVariant={toggleVariant}
                onToggleProduct={toggleProduct}
                showCsvQty={usingCsv}
                emptyMessage={
                  usingCsv
                    ? "No rows matched a tracked variant. Download the unmatched rows to check them."
                    : "No tracked variants match these filters."
                }
              />

              {usingCsv
                ? csvTotalPages > 1 && (
                    <Pager
                      page={csvSafePage}
                      totalPages={csvTotalPages}
                      label={`${csvVisible.length.toLocaleString()} variants`}
                      onPage={setCsvPage}
                    />
                  )
                : preview && preview.totalPages > 1 && (
                    <Pager
                      page={preview.page}
                      totalPages={preview.totalPages}
                      label={`${preview.matchingVariants.toLocaleString()} matching variants`}
                      onPage={setPage}
                    />
                  )}
            </>
          )}
        </>
      )}

      {/* Start */}
      <Form method="post" className="mt-6 flex items-center justify-end gap-4" onSubmit={handleStartSubmit}>
        <input type="hidden" name="intent" value="start" />
        <input type="hidden" name="mode" value={mode} />
        <input type="hidden" name="name" value={name} />
        <input type="hidden" name="notes" value={notes} />
        <input type="hidden" name="scopeSource" value={usingCsv ? "CSV" : "FILTERS"} />
        {usingCsv ? (
          <>
            <input type="hidden" name="csvSelection" value={JSON.stringify(csvSel)} />
            <input type="hidden" name="previewVariantCount" value={String(csvFinal.length)} />
          </>
        ) : (
          <input type="hidden" name="scope" value={JSON.stringify(scope)} />
        )}
        {actionData?.error && <p className="text-sm text-red-600 dark:text-red-400">{actionData.error}</p>}
        <button
          type="submit"
          disabled={!canStart || starting}
          className="text-sm font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg px-5 py-2.5"
        >
          {starting
            ? "Starting…"
            : mode === "FREE_SCAN"
              ? "Start free scan"
              : `Start stocktake${totals ? ` (${totals.variants.toLocaleString()} variants)` : ""}`}
        </button>
      </Form>
    </main>
  );
}

function Pager({ page, totalPages, label, onPage }: {
  page: number;
  totalPages: number;
  label: string;
  onPage: (p: number) => void;
}) {
  return (
    <div className="flex items-center justify-between mt-4">
      <div>
        {page > 1 && (
          <button type="button" onClick={() => onPage(page - 1)} className="text-sm text-indigo-600 dark:text-indigo-400 hover:underline">← Previous</button>
        )}
      </div>
      <span className="text-sm text-gray-500 dark:text-gray-400">
        Page {page} of {totalPages} · {label}
      </span>
      <div>
        {page < totalPages && (
          <button type="button" onClick={() => onPage(page + 1)} className="text-sm text-indigo-600 dark:text-indigo-400 hover:underline">Next →</button>
        )}
      </div>
    </div>
  );
}

function downloadUnmatched(result: CsvMatchResult) {
  const blob = new Blob([buildUnmatchedCsv(result)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${result.fileName.replace(/\.csv$/i, "")}-unmatched.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function CsvUploadPanel({ file, loading, error, result, inputRef, onFile, onClear, includeAllVariants, onToggleIncludeAll }: {
  file: File | null;
  loading: boolean;
  error: string | null;
  result: CsvMatchResult | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onFile: (f: File | null) => void;
  onClear: () => void;
  includeAllVariants: boolean;
  onToggleIncludeAll: (on: boolean) => void;
}) {
  const [showIssues, setShowIssues] = useState(false);
  const c = result?.counts;
  const siblingCount = result ? result.variants.filter((v) => !v.fromCsv).length : 0;

  return (
    <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-5 mb-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="inline-flex items-center gap-2 text-sm font-medium bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200">
          <Upload size={14} />
          {file ? "Choose a different CSV" : "Choose CSV"}
          <input
            ref={inputRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => onFile(e.target.files?.[0] ?? null)}
          />
        </label>
        {file && <span className="text-sm text-gray-600 dark:text-gray-300 font-mono">{file.name}</span>}
        {file && (
          <button type="button" onClick={onClear} className="text-xs text-gray-500 hover:underline">Clear</button>
        )}
        {loading && <span className="text-xs text-gray-400">Matching…</span>}
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500">
        Needs a SKU column (SKU, Item Code, Item #, Stock Code) or a barcode column (Barcode, UPC, EAN). Quantity
        (Quantity, Qty, Order Qty, Ordered) is optional and kept for reference only. Up to {CSV_SCOPE_MAX_ROWS.toLocaleString()} rows.
        Matching is exact: SKU (any case), then barcode. Only variants with inventory tracking on are included.
      </p>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {result && c && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <ReportCard label="Matched" value={c.matched} tone="ok" note="variants found, tracking on" />
            <ReportCard label="Unmatched" value={c.unmatched} tone={c.unmatched ? "bad" : "muted"} note="SKU / barcode not in last sync" />
            <ReportCard label="Duplicate" value={c.duplicate} tone={c.duplicate ? "warn" : "muted"} note="rows merged, quantities summed" />
            <ReportCard label="Tracking off" value={c.untracked} tone={c.untracked ? "warn" : "muted"} note="inventory not tracked in Shopify" />
            <ReportCard label="Ambiguous" value={c.ambiguous} tone={c.ambiguous ? "bad" : "muted"} note="matches several variants, not guessed" />
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {c.totalRows.toLocaleString()} rows read from {result.fileName}. Columns used:{" "}
            {[
              result.columns.sku && `SKU = "${result.columns.sku}"`,
              result.columns.barcode && `barcode = "${result.columns.barcode}"`,
              result.columns.quantity ? `quantity = "${result.columns.quantity}"` : "no quantity column",
              result.columns.name && `name = "${result.columns.name}"`,
            ].filter(Boolean).join(", ")}.
          </p>

          {(c.unreadableQty > 0 || c.conflicts > 0) && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-4 py-3 text-xs text-amber-800 dark:text-amber-300 space-y-2">
              {c.unreadableQty > 0 && (
                <p>
                  <strong>{c.unreadableQty} quantity unreadable:</strong> not a whole number, so the CSV qty is left blank
                  (rows {result.unreadableQtyRows.slice(0, 20).map((r) => `${r.rowNumber} "${r.value}"`).join(", ")}
                  {result.unreadableQtyRows.length > 20 ? ", …" : ""}).
                </p>
              )}
              {c.conflicts > 0 && (
                <div>
                  <strong>{c.conflicts} SKU/barcode conflict{c.conflicts === 1 ? "" : "s"}:</strong> the SKU and barcode point to different variants. Matched by SKU.
                  <ul className="mt-1 list-disc ml-5">
                    {result.conflicts.slice(0, 20).map((x) => (
                      <li key={x.rowNumber}>
                        Row {x.rowNumber}: SKU "{x.sku}" → {x.skuVariant}; barcode "{x.barcode}" → {x.barcodeVariant}
                      </li>
                    ))}
                    {result.conflicts.length > 20 && <li>…and {result.conflicts.length - 20} more</li>}
                  </ul>
                </div>
              )}
            </div>
          )}

          {result.duplicates.length > 0 && (
            <details className="text-xs text-gray-600 dark:text-gray-300">
              <summary className="cursor-pointer font-medium">
                {c.duplicate} duplicate row{c.duplicate === 1 ? "" : "s"} merged into {result.duplicates.length} variant{result.duplicates.length === 1 ? "" : "s"}
              </summary>
              <ul className="mt-2 list-disc ml-5 space-y-0.5">
                {result.duplicates.map((d) => (
                  <li key={d.variantId}>
                    {d.label}: rows {d.rowNumbers.join(", ")}; qty {d.quantities.map((q) => (q == null ? "blank" : q)).join(" + ")} ={" "}
                    {d.total ?? "blank"}
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              disabled={result.issues.length === 0}
              onClick={() => downloadUnmatched(result)}
              className="inline-flex items-center gap-1.5 text-sm font-medium border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-1.5 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download size={14} /> Download unmatched rows ({result.issues.length.toLocaleString()})
            </button>
            {result.issues.length > 0 && (
              <button type="button" onClick={() => setShowIssues((s) => !s)} className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline">
                {showIssues ? "Hide" : "Show"} reasons
              </button>
            )}
            <label className="inline-flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200 ml-auto">
              <input
                type="checkbox"
                checked={includeAllVariants}
                onChange={(e) => onToggleIncludeAll(e.target.checked)}
                className="accent-indigo-600"
              />
              Include all variants of matched products
              <span className="text-xs text-gray-400">(+{siblingCount.toLocaleString()} tracked)</span>
            </label>
          </div>

          {showIssues && result.issues.length > 0 && (
            <div className="max-h-72 overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-lg">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800">
                  <tr>
                    <th className="text-left px-3 py-1.5 font-medium">Row</th>
                    <th className="text-left px-3 py-1.5 font-medium">Status</th>
                    <th className="text-left px-3 py-1.5 font-medium">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {result.issues.slice(0, 500).map((r) => (
                    <tr key={r.rowNumber} className="border-t border-gray-100 dark:border-gray-700 align-top">
                      <td className="px-3 py-1.5 tabular-nums">{r.rowNumber}</td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        {r.kind === "UNTRACKED" ? "Tracking off" : r.kind === "AMBIGUOUS" ? "Ambiguous" : "Unmatched"}
                      </td>
                      <td className="px-3 py-1.5 text-gray-600 dark:text-gray-300">{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {result.issues.length > 500 && (
                <p className="px-3 py-2 text-xs text-gray-400">Showing the first 500. Download for the full list.</p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ReportCard({ label, value, note, tone }: { label: string; value: number; note: string; tone: "ok" | "warn" | "bad" | "muted" }) {
  const color =
    tone === "ok"
      ? "text-green-700 dark:text-green-400"
      : tone === "warn"
        ? "text-amber-700 dark:text-amber-400"
        : tone === "bad"
          ? "text-red-600 dark:text-red-400"
          : "text-gray-400 dark:text-gray-500";
  return (
    <div className="rounded-lg border border-gray-100 dark:border-gray-700 px-3 py-2">
      <div className="text-xs text-gray-500 dark:text-gray-400">{label}</div>
      <div className={`text-lg font-semibold tabular-nums ${color}`}>{value.toLocaleString()}</div>
      <div className="text-[11px] text-gray-400 dark:text-gray-500">{note}</div>
    </div>
  );
}

function ModeCard({ active, onClick, icon, title, body }: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  body: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "text-left rounded-2xl border p-5 transition-colors",
        active
          ? "border-indigo-500 bg-indigo-50 dark:bg-indigo-900/20 ring-1 ring-indigo-500"
          : "border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 hover:border-gray-300 dark:hover:border-gray-600",
      ].join(" ")}
    >
      <div className="flex items-center gap-2 mb-1 text-gray-800 dark:text-gray-100 font-medium">
        <span className={active ? "text-indigo-600 dark:text-indigo-400" : "text-gray-400"}>{icon}</span>
        {title}
      </div>
      <p className="text-sm text-gray-500 dark:text-gray-400">{body}</p>
    </button>
  );
}

function FilterSelect({ label, value, onChange, options }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
}) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={`${inputCls} w-full`}>
        <option value="">All</option>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    </label>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-gray-500 dark:text-gray-400">{label}</div>
      <div className="text-lg font-semibold tabular-nums text-gray-800 dark:text-gray-100">{value}</div>
    </div>
  );
}

function PreviewTable({ rows, loading, excludedProductIds, onToggleVariant, onToggleProduct, showCsvQty, emptyMessage }: {
  rows: PreviewRow[];
  loading: boolean;
  excludedProductIds: string[];
  onToggleVariant: (variantId: string) => void;
  onToggleProduct: (productId: string) => void;
  showCsvQty: boolean;
  emptyMessage: string;
}) {
  if (loading) {
    return (
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 px-6 py-12 text-center text-sm text-gray-400">
        Loading preview…
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 px-6 py-12 text-center text-sm text-gray-400 dark:text-gray-500">
        {emptyMessage}
      </div>
    );
  }

  // Rows arrive ordered by product, so consecutive rows form each family.
  const groups: { productId: string; title: string; vendor: string | null; rows: PreviewRow[] }[] = [];
  for (const r of rows) {
    const last = groups[groups.length - 1];
    if (last && last.productId === r.productId) last.rows.push(r);
    else groups.push({ productId: r.productId, title: r.title, vendor: r.vendor, rows: [r] });
  }
  const colCount = showCsvQty ? 9 : 8;

  return (
    <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
            <th className="w-10 px-4 py-3"></th>
            <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Variant</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">SKU</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Barcode</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Status</th>
            {showCsvQty && <th className="text-right px-4 py-3 font-medium text-gray-600 dark:text-gray-400">CSV qty</th>}
            <th className="text-right px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Qty</th>
            <th className="text-right px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Cost</th>
            <th className="text-right px-4 py-3 font-medium text-gray-600 dark:text-gray-400">Value</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => {
            const familyRemoved = excludedProductIds.includes(g.productId);
            return [
              <tr key={`p-${g.productId}`} className="bg-gray-50/60 dark:bg-gray-800/50 border-y border-gray-100 dark:border-gray-700">
                <td colSpan={colCount} className="px-4 py-2">
                  <div className="flex items-center justify-between gap-4">
                    <div className={familyRemoved ? "line-through text-gray-400" : ""}>
                      <span className="font-medium text-gray-800 dark:text-gray-100">{g.title}</span>
                      {g.vendor && <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">{g.vendor}</span>}
                    </div>
                    <button
                      type="button"
                      onClick={() => onToggleProduct(g.productId)}
                      className={`text-xs font-medium whitespace-nowrap ${familyRemoved ? "text-indigo-600 dark:text-indigo-400" : "text-red-600 dark:text-red-400"} hover:underline`}
                    >
                      {familyRemoved ? "Restore family" : "Remove family"}
                    </button>
                  </div>
                </td>
              </tr>,
              ...g.rows.map((r) => {
                const value = r.cost != null ? r.cost * r.currentInventory : null;
                return (
                  <tr key={r.variantId} className={`border-b border-gray-100 dark:border-gray-700 ${r.excluded ? "opacity-40" : ""}`}>
                    <td className="px-4 py-2">
                      <input
                        type="checkbox"
                        checked={!r.excluded}
                        disabled={familyRemoved}
                        onChange={() => onToggleVariant(r.variantId)}
                        title={r.excluded ? "Add back to scope" : "Remove from scope"}
                        className="accent-indigo-600"
                      />
                    </td>
                    <td className="px-4 py-2 text-gray-700 dark:text-gray-300">
                      {r.variantTitle}
                      {showCsvQty && r.fromCsv === false && (
                        <span className="ml-2 text-[11px] text-gray-400 dark:text-gray-500">added (all variants)</span>
                      )}
                    </td>
                    <td className="px-4 py-2 font-mono text-xs text-gray-600 dark:text-gray-400">{r.sku ?? "—"}</td>
                    <td className="px-4 py-2 font-mono text-xs text-gray-600 dark:text-gray-400">{r.barcode || "—"}</td>
                    <td className="px-4 py-2 text-xs text-gray-500 dark:text-gray-400">{r.status}</td>
                    {showCsvQty && (
                      <td className="px-4 py-2 text-right tabular-nums text-gray-600 dark:text-gray-400">{r.referenceQty ?? "—"}</td>
                    )}
                    <td className={`px-4 py-2 text-right tabular-nums ${r.currentInventory < 0 ? "text-red-600 dark:text-red-400" : "text-gray-700 dark:text-gray-300"}`}>
                      {r.currentInventory}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-600 dark:text-gray-400">{r.cost != null ? money(r.cost) : "—"}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-gray-600 dark:text-gray-400">{value != null ? money(value) : "—"}</td>
                  </tr>
                );
              }),
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}
