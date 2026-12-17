import { formatInTimeZone, fromZonedTime } from "date-fns-tz";

const YMD = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_TZ = "Africa/Johannesburg";

function safeTz(tz: string | null | undefined): string {
  const trimmed = (tz ?? "").trim();
  return trimmed || DEFAULT_TZ;
}

/** Salon calendar day (YYYY-MM-DD) for an expiry instant stored as ISO. */
export function salonExpiryYmdFromIso(iso: string | null | undefined, tz: string | null | undefined): string {
  if (!iso) return "";
  const instant = new Date(iso);
  if (!Number.isFinite(instant.getTime())) return "";
  return formatInTimeZone(instant, safeTz(tz), "yyyy-MM-dd");
}

/** End of the salon calendar day as an ISO instant (23:59:59.999 in the salon zone). */
export function salonExpiryEndIsoFromYmd(
  ymd: string | null | undefined,
  tz: string | null | undefined,
): string | null {
  const trimmed = (ymd ?? "").trim();
  if (!trimmed || !YMD.test(trimmed)) return null;
  const zone = safeTz(tz);
  const endLocal = fromZonedTime(`${trimmed}T23:59:59.999`, zone);
  if (!Number.isFinite(endLocal.getTime())) return null;
  return endLocal.toISOString();
}