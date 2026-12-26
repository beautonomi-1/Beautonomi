import { formatInTimeZone } from "date-fns-tz";
import type { BookingState } from "@/app/booking/components/booking-flow";
import { houseCallAddressFromHold, houseCallAddressReady } from "@/lib/public-booking/house-call-address-from-hold";

export function slotStateFromHold(
  holdId: string,
  row: {
    expires_at?: string;
    start_at?: string;
    end_at?: string;
    provider_timezone?: string | null;
    location_type?: string | null;
    location_id?: string | null;
    address_snapshot?: unknown;
    travel_fee?: number | null;
    travel_distance_km?: number | null;
    metadata?: unknown;
  },
  prev: BookingState,
): Partial<BookingState> {
  if (!row.start_at) return { holdId };
  const tz = row.provider_timezone?.trim() || "UTC";
  const start = new Date(row.start_at);
  const ymd = formatInTimeZone(start, tz, "yyyy-MM-dd");
  const [y, m, d] = ymd.split("-").map((n) => Number(n));
  const holdAddress = houseCallAddressFromHold(row);
  const isSalon = row.location_type !== "at_home";
  return {
    holdId,
    holdExpiresAt: row.expires_at,
    selectedSlotStart: row.start_at,
    selectedSlotEnd: row.end_at ?? null,
    selectedTimeSlot: formatInTimeZone(start, tz, "HH:mm"),
    selectedDate: new Date(y, (m || 1) - 1, d || 1),
    providerTimezone: tz,
    ...(isSalon
      ? { mode: "salon" as const, selectedLocationId: row.location_id ?? prev.selectedLocationId }
      : { mode: "mobile" as const }),
    ...(holdAddress && !houseCallAddressReady(prev.address)
      ? {
          address: {
            ...(prev.address ?? {}),
            ...holdAddress,
            travelFee: row.travel_fee != null ? Number(row.travel_fee) : prev.address?.travelFee,
            distanceKm:
              row.travel_distance_km != null ? Number(row.travel_distance_km) : prev.address?.distanceKm,
          },
        }
      : {}),
  };
}