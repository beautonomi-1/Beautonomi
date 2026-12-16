import { dateRangeBoundsUtc, formatDateYmd, resolveTz } from "@/lib/dates/provider-tz";

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Salon calendar day (YYYY-MM-DD) for an expiry instant stored as ISO. */
export function salonExpiryYmdFromIso(iso: string | null | undefined, tz: string): string {
  if (!iso) return "";
  const instant = new Date(iso);
  if (!Number.isFinite(instant.getTime())) return "";
  return formatDateYmd(instant, resolveTz(tz));
}

/** End of the salon calendar day as an ISO instant (23:59:59.999 in the salon zone). */
export function salonExpiryEndIsoFromYmd(
  ymd: string | null | undefined,
  tz: string,
): string | undefined {
  const trimmed = (ymd ?? "").trim();
  if (!trimmed || !YMD.test(trimmed)) return undefined;
  const { toIso } = dateRangeBoundsUtc(trimmed, trimmed, resolveTz(tz));
  return toIso;
}