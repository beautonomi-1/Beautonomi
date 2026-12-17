import { getTravelBuffer } from "@/lib/config/house-call-config";

/** Canonical scheduling buffer for at-home visits (minutes). */
export function resolveTravelBufferMinutes(travelTimeMinutes?: number | null): number {
  const tt =
    travelTimeMinutes != null && Number.isFinite(Number(travelTimeMinutes))
      ? Number(travelTimeMinutes)
      : undefined;
  return getTravelBuffer("mobile", tt);
}