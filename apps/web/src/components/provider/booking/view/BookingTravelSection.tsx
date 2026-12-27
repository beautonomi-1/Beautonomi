"use client";

import { useTranslation } from "@beautonomi/i18n";

import { Home, MapPin } from "lucide-react";
import type { Appointment } from "@/lib/provider-portal/types";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import { BookingSectionCard, BookingSectionLabel, BookingSummaryRow } from "../ui";

interface BookingTravelSectionProps {
  appointment: Appointment;
}

export function BookingTravelSection({ appointment }: BookingTravelSectionProps) {
  const { t } = useTranslation();
  const { format: formatMoney } = useProviderMoneyFormat();
  if (appointment.location_type !== "at_home") return null;

  const raw = appointment as unknown as Record<string, unknown>;
  const travelFee = Number(raw.travel_fee ?? raw.travel_fee_amount ?? 0);
  const quotedFee = Number(raw.travel_fee_quoted ?? 0);
  const overrideReason = String(raw.travel_fee_override_reason ?? "").trim();
  const areaOverride = Boolean(raw.service_area_override);
  const areaReason = String(raw.service_area_override_reason ?? "").trim();
  const line1 = String(raw.address_line1 ?? "");
  const city = String(raw.address_city ?? "");
  const state = String(raw.address_state ?? "");
  const postal = String(raw.address_postal_code ?? "");

  const addressParts = [line1, city, state, postal].filter(Boolean);
  if (addressParts.length === 0 && travelFee <= 0 && quotedFee <= 0 && !areaOverride) return null;

  return (
    <BookingSectionCard>
      <BookingSectionLabel className="mb-2 flex items-center gap-1.5">
        <Home className="h-4 w-4" />
        {t("web.provider.bookings.detail.atHome.title")}
      </BookingSectionLabel>
      {addressParts.length > 0 ? (
        <p className="text-sm text-gray-700 flex items-start gap-1.5 mb-2">
          <MapPin className="h-4 w-4 shrink-0 text-gray-400 mt-0.5" />
          {addressParts.join(", ")}
        </p>
      ) : null}
      {travelFee > 0 ? <BookingSummaryRow label={t("web.provider.bookings.detail.paymentDetails.travelFee")} value={formatMoney(travelFee)} /> : null}
      {quotedFee > 0 && quotedFee !== travelFee ? (
        <BookingSummaryRow
          label={t("web.provider.bookings.detail.paymentDetails.travelQuoted")}
          value={formatMoney(quotedFee)}
        />
      ) : null}
      {overrideReason ? (
        <BookingSummaryRow
          label={t("web.provider.bookings.detail.paymentDetails.travelOverrideReason")}
          value={overrideReason}
        />
      ) : null}
      {areaOverride ? (
        <BookingSummaryRow
          label={t("web.provider.bookings.detail.paymentDetails.serviceAreaOverride")}
          value={areaReason || t("web.provider.bookings.detail.paymentDetails.serviceAreaOverrideYes")}
        />
      ) : null}
    </BookingSectionCard>
  );
}
