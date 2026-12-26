/**
 * Paystack redirect target for normal booking payments.
 * Deep-link URL: `ExpoLinking.createURL("book/paystack")`.
 */
import { PaystackReturnScreen } from "@/components/payment/PaystackReturnScreen";
import type { RouteTarget } from "@/lib/payments/resolvePaystackVerifyRoute";
import { useTranslation } from "@beautonomi/i18n";
import { useLocalSearchParams } from "expo-router";
import { useCallback, useMemo } from "react";

function resolveBookingTarget(verifyData: unknown): RouteTarget | null {
  let cur: unknown = verifyData;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    const o = cur as Record<string, unknown>;
    const bookingId =
      (typeof o.bookingId === "string" && o.bookingId.trim()) ||
      (typeof o.booking_id === "string" && o.booking_id.trim());
    if (bookingId) {
      return { pathname: "/(app)/booking-detail", params: { id: bookingId } };
    }
    cur = o.data;
  }
  return null;
}

/**
 * Additional-charge returns carry `charge_id`; land on that charge row. `payment_return=1`
 * stops booking-detail from auto-starting a new checkout while the charge settles.
 */
function resolveBookingReturnTarget(
  verifyData: unknown,
  chargeId: string,
  bookingIdParam: string,
): RouteTarget | null {
  const target = resolveBookingTarget(verifyData);
  if (!chargeId) return target;
  const bookingId = target?.params?.id || bookingIdParam;
  if (!bookingId) return target;
  return {
    pathname: "/(app)/booking-detail",
    params: {
      id: bookingId,
      focus: "additional_charge",
      charge_id: chargeId,
      payment_return: "1",
    },
  };
}

const FALLBACK: RouteTarget = { pathname: "/(app)/(tabs)/bookings" };

function cancelledRouteForParams(
  holdId: string,
  bookingId: string,
  rescheduleId: string,
): RouteTarget {
  if (holdId) {
    return {
      pathname: "/(app)/book/continue",
      params: { hold_id: holdId, ...(rescheduleId ? { reschedule_booking_id: rescheduleId } : {}) },
    };
  }
  if (bookingId) {
    return { pathname: "/(app)/booking-detail", params: { id: bookingId } };
  }
  return FALLBACK;
}

function firstParam(value: string | string[] | undefined): string {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" ? v.trim() : "";
}

export default function BookPaystackReturnScreen() {
  const { t } = useTranslation();
  const params = useLocalSearchParams<{
    charge_id?: string | string[];
    booking_id?: string | string[];
    hold_id?: string | string[];
    reschedule_booking_id?: string | string[];
  }>();
  const chargeId = firstParam(params.charge_id);
  const bookingIdParam = firstParam(params.booking_id);
  const holdIdParam = firstParam(params.hold_id);
  const rescheduleIdParam = firstParam(params.reschedule_booking_id);
  const pr = (key: string) =>
    t(`customer.mobile.components.paystackReturn.${key}`) as string;
  const labels = useMemo(
    () => ({
      verifying: pr("bookVerifying"),
      returning: pr("bookReturning"),
      fallbackCta: pr("bookFallbackCta"),
      continueCta: pr("bookContinueCta"),
    }),
    [t],
  );
  const resolveTarget = useCallback(
    (verifyData: unknown) => resolveBookingReturnTarget(verifyData, chargeId, bookingIdParam),
    [chargeId, bookingIdParam],
  );

  const cancelledRoute = useMemo(
    () => cancelledRouteForParams(holdIdParam, bookingIdParam, rescheduleIdParam),
    [holdIdParam, bookingIdParam, rescheduleIdParam],
  );

  return (
    <PaystackReturnScreen
      resolveTarget={resolveTarget}
      cancelledRoute={cancelledRoute}
      fallbackRoute={FALLBACK}
      labels={labels}
    />
  );
}
