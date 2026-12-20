/** Human-readable payment status for receipts, PDF badges, and exports. */
export function paymentStateLabel(paymentStatus: string | null | undefined): string {
  const s = String(paymentStatus ?? "pending").toLowerCase();
  switch (s) {
    case "paid":
      return "Paid in full";
    case "partially_paid":
      return "Partially paid";
    case "partially_refunded":
      return "Partially refunded";
    case "refunded":
      return "Refunded";
    case "pending":
      return "Payment pending";
    case "failed":
    case "payment_failed":
    case "declined":
      return "Payment failed";
    default:
      return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

export type PaymentStateTone = "success" | "warning" | "danger" | "neutral";

/** Human-readable additional-charge status for receipts, PDFs, and email. */
export function chargeStatusLabel(status: string | null | undefined): string {
  const s = String(status ?? "").toLowerCase();
  if (s === "partially_refunded") return "Partially refunded";
  if (s === "refunded") return "Refunded";
  if (s === "paid") return "Paid";
  if (s === "pending") return "Pending approval";
  if (s === "approved") return "Awaiting payment";
  if (s === "rejected") return "Declined";
  return "Extra charge";
}

export function paymentStateTone(paymentStatus: string | null | undefined): PaymentStateTone {
  const s = String(paymentStatus ?? "pending").toLowerCase();
  if (s === "paid") return "success";
  if (s === "partially_refunded" || s === "partially_paid") return "warning";
  if (s === "failed" || s === "payment_failed" || s === "declined") return "danger";
  if (s === "refunded") return "neutral";
  return "warning";
}