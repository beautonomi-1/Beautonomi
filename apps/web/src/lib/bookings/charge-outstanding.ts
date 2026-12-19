/**
 * Additional charges that still require customer action (approve or pay).
 */
export function isChargeOutstanding(status: string | null | undefined): boolean {
  const s = String(status ?? "").toLowerCase();
  return s === "pending" || s === "approved";
}

export function isChargeSettledForOutstanding(status: string | null | undefined): boolean {
  const s = String(status ?? "").toLowerCase();
  return (
    s === "paid" ||
    s === "rejected" ||
    s === "refunded" ||
    s === "partially_refunded"
  );
}