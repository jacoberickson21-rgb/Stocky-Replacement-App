// Display-only line total: qty × cost, blanks/NaN treated as 0, negatives preserved
export function lineTotal(qty: unknown, cost: unknown): number {
  const q = Number(qty);
  const c = Number(cost);
  return (Number.isFinite(q) ? q : 0) * (Number.isFinite(c) ? c : 0);
}

// en-US currency with 2 decimals; negatives as -$12.50, NaN/blank as $0.00
export function formatCurrency(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  const abs = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 && abs !== "0.00" ? `-$${abs}` : `$${abs}`;
}
