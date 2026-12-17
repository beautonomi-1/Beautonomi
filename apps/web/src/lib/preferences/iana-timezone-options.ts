/**
 * Account and provider timezone pickers must store IANA zones.
 * Quiet hours and booking clocks pass the value to `Intl.DateTimeFormat`.
 * Offset codes such as `GMT+2` are not IANA zones, and the old CMS labels
 * called that offset "Eastern European Time", which observes daylight saving.
 * South Africa is `Africa/Johannesburg` (SAST, UTC+2 all year).
 */

export type TimezonePreferenceOption = {
  id: string;
  type: "timezone";
  code: string;
  name: string;
  display_order: number;
};

type ZoneRow = { zone: string; place: string; region: string };

const ZONES: readonly ZoneRow[] = [
  { zone: "Africa/Johannesburg", place: "Johannesburg", region: "South Africa" },
  { zone: "Africa/Cape_Town", place: "Cape Town", region: "South Africa" },
  { zone: "Africa/Nairobi", place: "Nairobi", region: "Kenya" },
  { zone: "Africa/Lagos", place: "Lagos", region: "Nigeria" },
  { zone: "Africa/Accra", place: "Accra", region: "Ghana" },
  { zone: "Africa/Cairo", place: "Cairo", region: "Egypt" },
  { zone: "Africa/Casablanca", place: "Casablanca", region: "Morocco" },
  { zone: "Europe/London", place: "London", region: "United Kingdom" },
  { zone: "Europe/Lisbon", place: "Lisbon", region: "Portugal" },
  { zone: "Europe/Dublin", place: "Dublin", region: "Ireland" },
  { zone: "Europe/Paris", place: "Paris", region: "France" },
  { zone: "Europe/Berlin", place: "Berlin", region: "Germany" },
  { zone: "Europe/Amsterdam", place: "Amsterdam", region: "Netherlands" },
  { zone: "Europe/Madrid", place: "Madrid", region: "Spain" },
  { zone: "Europe/Rome", place: "Rome", region: "Italy" },
  { zone: "Europe/Athens", place: "Athens", region: "Greece" },
  { zone: "Europe/Moscow", place: "Moscow", region: "Russia" },
  { zone: "Atlantic/Azores", place: "Azores", region: "Portugal" },
  { zone: "America/New_York", place: "New York", region: "United States" },
  { zone: "America/Chicago", place: "Chicago", region: "United States" },
  { zone: "America/Denver", place: "Denver", region: "United States" },
  { zone: "America/Los_Angeles", place: "Los Angeles", region: "United States" },
  { zone: "America/Phoenix", place: "Phoenix", region: "United States" },
  { zone: "America/Anchorage", place: "Anchorage", region: "United States" },
  { zone: "Pacific/Honolulu", place: "Honolulu", region: "United States" },
  { zone: "America/Toronto", place: "Toronto", region: "Canada" },
  { zone: "America/Halifax", place: "Halifax", region: "Canada" },
  { zone: "America/Sao_Paulo", place: "São Paulo", region: "Brazil" },
  { zone: "America/Argentina/Buenos_Aires", place: "Buenos Aires", region: "Argentina" },
  { zone: "Asia/Dubai", place: "Dubai", region: "United Arab Emirates" },
  { zone: "Asia/Karachi", place: "Karachi", region: "Pakistan" },
  { zone: "Asia/Kolkata", place: "Kolkata", region: "India" },
  { zone: "Asia/Dhaka", place: "Dhaka", region: "Bangladesh" },
  { zone: "Asia/Bangkok", place: "Bangkok", region: "Thailand" },
  { zone: "Asia/Singapore", place: "Singapore", region: "Singapore" },
  { zone: "Asia/Shanghai", place: "Shanghai", region: "China" },
  { zone: "Asia/Tokyo", place: "Tokyo", region: "Japan" },
  { zone: "Australia/Sydney", place: "Sydney", region: "Australia" },
  { zone: "Pacific/Auckland", place: "Auckland", region: "New Zealand" },
  { zone: "UTC", place: "UTC", region: "Coordinated Universal Time" },
];

/** True for city zones and UTC. Offset strings such as `GMT+2` are rejected. */
export function isSelectableIanaTimeZone(raw: string | null | undefined): boolean {
  const tz = (raw ?? "").trim();
  if (!tz || tz.length > 64) return false;
  if (tz.startsWith("Etc/")) return false;
  if (tz !== "UTC" && !/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/.test(tz)) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Current offset, e.g. `UTC+02:00`. Uses the zone's rules on `now`, including daylight saving. */
export function formatUtcOffset(zone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    timeZoneName: "longOffset",
    hour: "2-digit",
  }).formatToParts(now);
  const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const match = raw.match(/([+-])(\d{1,2})(?::?(\d{2}))?/);
  if (!match) return "UTC+00:00";
  const sign = match[1];
  const hours = match[2].padStart(2, "0");
  const mins = (match[3] ?? "00").padStart(2, "0");
  return `UTC${sign}${hours}:${mins}`;
}

export function timezonePreferenceLabel(row: ZoneRow, now: Date = new Date()): string {
  if (row.zone === "UTC") return "UTC (Coordinated Universal Time)";
  return `${row.place} (${row.region}, ${formatUtcOffset(row.zone, now)})`;
}

export function ianaTimezonePreferenceOptions(now: Date = new Date()): TimezonePreferenceOption[] {
  return ZONES.filter((row) => isSelectableIanaTimeZone(row.zone)).map((row, index) => ({
    id: `iana-${row.zone}`,
    type: "timezone",
    code: row.zone,
    name: timezonePreferenceLabel(row, now),
    display_order: index,
  }));
}
