import type { BookingDisplayTone } from "./paymentStatusDisplay";

export type StatusToneColors = {
  /** Pill background */
  bg: string;
  /** Pill text (WCAG AA on `bg`) */
  fg: string;
  border: string;
  /** Solid accent for dots and icons */
  dot: string;
};

/** One colour scale for booking status pills on web, apps and PDF badges. */
export const STATUS_TONE_SCALE: Record<BookingDisplayTone, StatusToneColors> = {
  success: { bg: "#ECFDF5", fg: "#047857", border: "#A7F3D0", dot: "#22C55E" },
  warning: { bg: "#FFFBEB", fg: "#B45309", border: "#FDE68A", dot: "#F59E0B" },
  danger: { bg: "#FEF2F2", fg: "#B91C1C", border: "#FECACA", dot: "#EF4444" },
  info: { bg: "#EFF6FF", fg: "#1D4ED8", border: "#BFDBFE", dot: "#3B82F6" },
  neutral: { bg: "#F9FAFB", fg: "#374151", border: "#E5E7EB", dot: "#9CA3AF" },
};

/** Tone for an additional-charge status (same scale as the payment pill). */
export function chargeStatusTone(status: string | null | undefined): BookingDisplayTone {
  const s = String(status ?? "").toLowerCase();
  if (s === "paid") return "success";
  if (s === "partially_refunded" || s === "pending" || s === "approved") return "warning";
  if (s === "rejected") return "danger";
  return "neutral";
}

export function statusToneColors(tone: string | null | undefined): StatusToneColors {
  return STATUS_TONE_SCALE[(tone ?? "neutral") as BookingDisplayTone] ?? STATUS_TONE_SCALE.neutral;
}
