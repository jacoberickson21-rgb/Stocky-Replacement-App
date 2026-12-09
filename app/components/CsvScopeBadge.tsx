import { FileSpreadsheet } from "lucide-react";

// "Scope: CSV (filename)" label for CSV-scoped stocktakes. Renders nothing otherwise.
export function CsvScopeBadge({ fileName }: { fileName: string | null }) {
  if (!fileName) return null;
  return (
    <span
      title="Scope came from an uploaded CSV. The CSV qty column is for reference only."
      className="ml-2 inline-flex items-center gap-1 align-middle text-xs font-medium px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300"
    >
      <FileSpreadsheet size={12} />
      Scope: CSV ({fileName})
    </span>
  );
}
