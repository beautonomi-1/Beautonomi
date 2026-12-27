"use client";

import { formatInTimeZone } from "date-fns-tz";
import { useTranslation } from "@beautonomi/i18n";
import { houseCallAddressFromHold } from "@/lib/public-booking/house-call-address-from-hold";

export type HoldSummaryInput = {
  hold_id?: string;
  start_at?: string;
  end_at?: string;
  location_type?: string;
  location_id?: string | null;
  address_snapshot?: unknown;
  provider_timezone?: string | null;
  travel_fee?: number;
  travel_distance_km?: number;
};

export function HoldAppointmentSummary({ hold }: { hold: HoldSummaryInput }) {
  const { t } = useTranslation();
  if (!hold.start_at) return null;
  const tz = hold.provider_timezone?.trim() || "UTC";
  const start = new Date(hold.start_at);
  const when = formatInTimeZone(start, tz, "EEEE d MMMM yyyy, h:mm a");
  const isHome = hold.location_type === "at_home";
  const addr = isHome ? houseCallAddressFromHold(hold) : null;
  const addressLine = addr?.fullAddress;

  return (
    <section className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-800">
      <p className="font-semibold text-gray-900">{when}</p>
      <p className="mt-1">
        {isHome
          ? t("web.booking.stepCalendar.houseCall")
          : t("checkout.atSalon")}
      </p>
      {addressLine ? <p className="mt-1 text-gray-600">{addressLine}</p> : null}
      {hold.travel_distance_km != null && Number(hold.travel_distance_km) > 0 ? (
        <p className="mt-1 text-gray-600">
          {Number(hold.travel_distance_km).toFixed(1)} km
          {hold.travel_fee != null && Number(hold.travel_fee) > 0
            ? ` · ${t("checkout.unpaid.travel", { defaultValue: "Travel" })}`
            : ""}
        </p>
      ) : null}
    </section>
  );
}