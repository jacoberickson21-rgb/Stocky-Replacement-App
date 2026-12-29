// Plain barcode text input with an icon (USB scanners type the code and press Enter).
// Moved unchanged from routes/invoices.upload.tsx so the manual line-item table can share it.
export function BarcodeIcon({ className = "w-4 h-4" }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="4" width="3" height="16" rx="0.5" />
      <rect x="7" y="4" width="1.5" height="16" rx="0.5" />
      <rect x="10.5" y="4" width="3" height="16" rx="0.5" />
      <rect x="15.5" y="4" width="1.5" height="16" rx="0.5" />
      <rect x="19" y="4" width="3" height="16" rx="0.5" />
    </svg>
  );
}

export function SimpleBarcodeInput({
  value,
  onChange,
  onCommit,
  name,
  placeholder = "Scan or type barcode…",
  inputClassName = "",
}: {
  value: string | null | undefined;
  onChange: (v: string) => void;
  onCommit?: (v: string) => void;
  name?: string;
  placeholder?: string;
  inputClassName?: string;
}) {
  const v = value ?? "";
  return (
    <div className="flex items-center gap-1.5 min-w-0">
      <BarcodeIcon className="w-3.5 h-3.5 text-gray-400 shrink-0" />
      <input
        type="text"
        name={name}
        value={v}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onCommit ? onCommit(v) : undefined;
          } else if (e.key === "Tab" && onCommit) {
            onCommit(v);
          }
        }}
        onBlur={() => onCommit && onCommit(v)}
        className={inputClassName}
      />
    </div>
  );
}
