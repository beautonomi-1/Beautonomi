export type WaitlistAppStatus = "waiting" | "notified" | "booked" | "expired";

/** Customer waitlist label. A held appointment stays booked after the preferred day. */
export function toWaitlistAppStatus(
  dbStatus: string | null,
  preferredDate: string | null,
  todayYmd: string,
): WaitlistAppStatus {
  if (dbStatus === "booked") return "booked";
  const slotPassed = !!preferredDate && preferredDate < todayYmd;
  if (
    slotPassed &&
    (dbStatus === "notified" || dbStatus === "contacted" || dbStatus === "waiting")
  ) {
    return "expired";
  }
  switch (dbStatus) {
    case "waiting":
      return "waiting";
    case "contacted":
    case "notified":
      return "notified";
    default:
      return "expired";
  }
}
