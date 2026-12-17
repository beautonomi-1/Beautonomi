import type { SupabaseClient } from "@supabase/supabase-js";
import { addMoney, computeVat, multiplyMoney, percentOf, subtractMoney, sumMoney } from "@beautonomi/utils";
import { providerVatSnapshotColumns, resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import { checkBookingConflict, canOverrideDoubleBooking } from "@/lib/bookings/conflict-check";
import { providerMoneyLocaleFromParts } from "@/lib/invoices/provider-money-locale";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";
import { resolveTz, fromBusinessTime } from "@/lib/dates/provider-tz";
import { syncAppointmentProductOrder } from "@/lib/orders/sync-appointment-product-order";
import { normalizePersistedServiceFeePercentage } from "@/lib/platform-service-fee-settings";
import { isProviderPortalBookingSource } from "@/lib/bookings/provider-booking-platform-fee";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";

type SeriesRow = {
  id: string;
  provider_id: string;
  customer_id: string | null;
  service_id: string | null;
  staff_id: string | null;
  location_id: string | null;
  metadata?: unknown;
  notes?: string | null;
};

type ServiceLine = { offering_id: string; staff_id?: string | null };
type ProductLine = {
  product_id: string;
  product_variant_id?: string | null;
  quantity: number;
  unit_price: number;
  total_price: number;
};
type AddonLine = {
  addon_id: string;
  addon_name?: string | null;
  quantity: number;
  price: number;
  currency?: string | null;
};

function toHhMmSs(t: string | null | undefined): string {
  const s = (t || "10:00:00").trim();
  if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  return "10:00:00";
}

function mapPortalStatusToDb(portalStatus: string): string {
  if (portalStatus === "booked") return "confirmed";
  if (portalStatus === "started") return "in_progress";
  return portalStatus;
}

function resolveServiceLines(row: SeriesRow): ServiceLine[] {
  const meta = row.metadata as { services?: ServiceLine[] } | null;
  if (Array.isArray(meta?.services) && meta!.services!.length > 0) {
    return meta!.services!.filter((s) => s?.offering_id);
  }
  if (row.service_id) {
    return [{ offering_id: row.service_id, staff_id: row.staff_id }];
  }
  return [];
}

function resolveProductLines(row: SeriesRow): ProductLine[] {
  const meta = row.metadata as { cart_items?: Array<Record<string, unknown>> } | null;
  if (!Array.isArray(meta?.cart_items)) return [];
  return meta.cart_items
    .filter((item) => item?.type === "product" && typeof item.product_id === "string")
    .map((item) => {
      const quantity = Math.max(1, Math.floor(Number(item.quantity || 1)) || 1);
      const unitPrice = Number(item.unit_price ?? item.unitPrice ?? 0) || 0;
      const totalPrice =
        Number(item.total ?? item.total_price ?? item.totalPrice ?? multiplyMoney(unitPrice, quantity)) || 0;
      return {
        product_id: String(item.product_id),
        product_variant_id:
          typeof item.product_variant_id === "string"
            ? item.product_variant_id
            : typeof item.productVariantId === "string"
              ? item.productVariantId
              : null,
        quantity,
        unit_price: unitPrice,
        total_price: totalPrice,
      };
    });
}

export function resolveAddonLines(row: Pick<SeriesRow, "metadata">): AddonLine[] {
  const meta = row.metadata as {
    addons?: Array<Record<string, unknown>>;
    cart_items?: Array<Record<string, unknown>>;
  } | null;
  const explicitAddons = Array.isArray(meta?.addons) ? meta.addons : [];
  const cartItemAddons = Array.isArray(meta?.cart_items)
    ? meta.cart_items.filter((item) => item?.type === "addon")
    : [];
  const addonRows = explicitAddons.length > 0 ? explicitAddons : cartItemAddons;
  if (addonRows.length === 0) return [];
  return addonRows
    .filter((item) => typeof (item.addon_id ?? item.addonId) === "string")
    .map((item) => {
      const quantity = Math.max(1, Math.floor(Number(item.quantity || 1)) || 1);
      const price = Number(item.price ?? item.unit_price ?? item.total ?? 0) || 0;
      const addonName =
        typeof item.addon_name === "string"
          ? item.addon_name
          : typeof item.addonName === "string"
            ? item.addonName
            : typeof item.name === "string"
              ? item.name
              : null;
      return {
        addon_id: String(item.addon_id ?? item.addonId),
        addon_name: addonName,
        quantity,
        price,
        currency: typeof item.currency === "string" ? item.currency : null,
      };
    });
}

const BUFFER_MINUTES = 15;

function taxSnapshotForRecurringLine(
  providerId: string,
  taxRate: number,
  inclusive: boolean,
  source: string,
): Record<string, unknown> {
  return {
    code: "RESOLVED",
    rate: taxRate,
    inclusive,
    jurisdiction: null,
    source,
    provider_id: providerId,
    resolved_at: new Date().toISOString(),
  };
}

/**
 * Create a single booking (+ booking_services) from a recurring series row. Does not charge payment.
 */
export async function createBookingFromRecurringSeries(
  admin: SupabaseClient,
  row: SeriesRow & {
    location_type?: string | null;
    preferred_time?: string | null;
    start_time?: string | null;
  },
  occurrenceDateYmd: string
): Promise<{ bookingId: string } | { error: string }> {
  if (!row.customer_id) {
    return { error: "missing_customer" };
  }

  const lines = resolveServiceLines(row);
  if (lines.length === 0) {
    return { error: "no_services" };
  }
  const productLines = resolveProductLines(row);
  const addonLines = resolveAddonLines(row);

  const timeStr = toHhMmSs(row.start_time || row.preferred_time);

  const { data: providerRow } = await admin
    .from("providers")
    .select("tenant_id, currency, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number, customer_fee_config_id, timezone")
    .eq("id", row.provider_id)
    .maybeSingle();

  const storedCurrency = (providerRow as { currency?: string | null } | null)?.currency;
  const storedTimezone = (providerRow as { timezone?: string | null } | null)?.timezone;
  const providerTenantId = (providerRow as { tenant_id?: string | null } | null)?.tenant_id ?? null;
  let tenantMoney: { default_timezone?: string | null; default_currency?: string | null } | null = null;
  if (
    providerTenantId &&
    (!normalizeProviderTimezone(storedTimezone) || !(storedCurrency ?? "").trim())
  ) {
    const { data: tenant } = await admin
      .from("tenants")
      .select("default_timezone, default_currency")
      .eq("id", providerTenantId)
      .maybeSingle();
    tenantMoney = tenant as { default_timezone?: string | null; default_currency?: string | null } | null;
  }
  const moneyLocale = providerMoneyLocaleFromParts(
    { timezone: storedTimezone, currency: storedCurrency },
    tenantMoney,
  );
  const currency = moneyLocale.currency;

  // Build the scheduled datetime in the provider's business timezone, then convert to UTC.
  // `occurrenceDateYmd` + `timeStr` represent wall-clock values in the salon's local time.
  const providerTz = resolveTz(moneyLocale.timezone);
  const [hh, mm, ss] = timeStr.split(":").map(Number);
  const [year, month, day] = occurrenceDateYmd.split("-").map(Number);
  const wallClockDate = new Date(year, month - 1, day, hh, mm, ss || 0);
  const scheduledAtLocal = fromBusinessTime(wallClockDate, providerTz);

  const offeringIds = [
    ...new Set([
      ...lines.map((l) => l.offering_id),
      ...addonLines.map((a) => a.addon_id),
    ]),
  ];
  const { data: offerings, error: offErr } = await admin
    .from("offerings")
    .select("id, title, price, duration_minutes, buffer_minutes, currency")
    .in("id", offeringIds)
    .eq("provider_id", row.provider_id);

  if (offErr || !offerings?.length) {
    return { error: `offerings_load_failed: ${offErr?.message || "none"}` };
  }

  const offeringMap = new Map(offerings.map((o: { id: string }) => [o.id, o]));
  const addonNameById = new Map(
    offerings.map((o: { id: string; title?: string | null }) => [
      o.id,
      String(o.title ?? "").trim(),
    ]),
  );

  let subtotal = 0;
  for (const line of lines) {
    const o = offeringMap.get(line.offering_id) as { price?: number } | undefined;
    if (!o) return { error: `unknown_offering:${line.offering_id}` };
    subtotal = addMoney(subtotal, Number(o.price || 0));
  }
  subtotal = addMoney(
    subtotal,
    productLines.reduce((sum, p) => addMoney(sum, Number(p.total_price || 0)), 0),
  );
  subtotal = addMoney(
    subtotal,
    addonLines.reduce(
      (sum, a) => addMoney(sum, multiplyMoney(Number(a.price || 0), Number(a.quantity || 1))),
      0,
    ),
  );

  const providerVat = await resolveProviderVat(admin, providerRow ?? {});
  const taxRate = providerVat.ratePercent;
  const vatSplit = computeVat({
    baseAmount: subtotal,
    ratePercent: taxRate,
    inclusive: providerVat.inclusive,
    currency,
  });
  const taxAmount = vatSplit.taxAmount;

  // Platform Fee — mirrors validate-booking.ts priority:
  //   1. Provider customer_fee_config_id  2. platform_settings.payouts fallback
  let serviceFeePercentage = 0;
  let serviceFeeAmount = 0;
  const providerFeeConfigId = (providerRow as any)?.customer_fee_config_id ?? null;
  if (providerFeeConfigId) {
    const { data: feeConfig } = await admin
      .from("platform_fee_config")
      .select("fee_type, fee_percentage, fee_fixed_amount")
      .eq("id", providerFeeConfigId)
      .eq("is_active", true)
      .maybeSingle();
    if (feeConfig) {
      if ((feeConfig as any).fee_type === "percentage") {
        serviceFeePercentage = Number((feeConfig as any).fee_percentage || 0);
        serviceFeeAmount = percentOf(subtotal, serviceFeePercentage);
      } else {
        serviceFeeAmount = Number((feeConfig as any).fee_fixed_amount || 0);
      }
    }
  }
  // Fallback to platform_settings.payouts when no provider override
  if (serviceFeeAmount === 0 && !providerFeeConfigId) {
    const { data: psRow } = await admin
      .from("platform_settings")
      .select("settings")
      .eq("is_active", true)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const payoutSettings = ((psRow as any)?.settings as Record<string, any> | null)?.payouts as
      | Record<string, any>
      | undefined;
    if (payoutSettings) {
      const feeType = (payoutSettings.platform_service_fee_type as string) || "fixed";
      if (feeType === "percentage") {
        serviceFeePercentage = Number(payoutSettings.platform_service_fee_percentage ?? 0);
        serviceFeeAmount = percentOf(subtotal, serviceFeePercentage);
      } else {
        serviceFeeAmount = Number(payoutSettings.platform_service_fee_fixed ?? 0);
      }
    }
  }

  const dbStatus = "confirmed";

  let cursor = new Date(scheduledAtLocal);
  const pBookingServices: Record<string, unknown>[] = [];
  const anyStaffLocationType =
    (row as { location_type?: string | null }).location_type === "at_home" ? "at_home" : "at_salon";
  for (const line of lines) {
    const o = offeringMap.get(line.offering_id) as {
      duration_minutes?: number;
      buffer_minutes?: number;
      price?: number;
      currency?: string;
    };
    const duration = Number(o.duration_minutes || 60);
    const buffer = Number(o.buffer_minutes || 0);
    const price = Number(o.price || 0);
    const cur = o.currency || currency;
    const start = new Date(cursor);
    const end = new Date(cursor.getTime() + duration * 60 * 1000);
    let staffId = line.staff_id ?? row.staff_id ?? null;
    if (staffId === "any") {
      const { resolveProviderAnyStaffToken } = await import(
        "@/lib/provider-booking/resolve-provider-any-staff-on-create"
      );
      const picked = await resolveProviderAnyStaffToken({
        supabaseAdmin: admin,
        providerId: row.provider_id,
        locationId: row.location_id,
        providerTimeZone: providerTz,
        scheduledAt: start.toISOString(),
        durationMinutes: duration,
        offeringId: line.offering_id,
        locationType: anyStaffLocationType,
        rawStaffId: "any",
      });
      if (picked.ok === false) {
        return { error: picked.code === "NO_STAFF_AVAILABLE" ? "no_staff_available" : "invalid_staff" };
      }
      staffId = picked.staffId;
    }
    pBookingServices.push({
      offering_id: line.offering_id,
      staff_id: staffId,
      duration_minutes: duration,
      price,
      currency: cur,
      tax_snapshot: taxSnapshotForRecurringLine(row.provider_id, taxRate, providerVat.inclusive, providerVat.source),
      scheduled_start_at: start.toISOString(),
      scheduled_end_at: end.toISOString(),
    });
    cursor = new Date(end.getTime() + buffer * 60 * 1000);
  }

  const primaryStaffId =
    (pBookingServices[0]?.staff_id as string | null | undefined) ?? row.staff_id ?? null;

  const startAt = new Date(pBookingServices[0]!.scheduled_start_at as string);
  const endAt = cursor;

  const metaAddr = row.metadata as {
    address?: Record<string, unknown>;
    pricing?: Record<string, unknown>;
    booking_source?: string;
    referral_source_id?: string | null;
  } | null;
  const addr = metaAddr?.address;
  const locationType = (row.location_type || "at_salon") as string;
  const pricingMeta = metaAddr?.pricing ?? {};
  const bookingSource =
    typeof metaAddr?.booking_source === "string" ? metaAddr.booking_source : "online";
  const zeroPortalPlatformFee = isProviderPortalBookingSource(bookingSource);
  // Attribution is captured once on the series and inherited by every
  // occurrence, so repeat visits stay credited to the source that won the client.
  const referralSourceId =
    typeof metaAddr?.referral_source_id === "string" && metaAddr.referral_source_id.length > 0
      ? metaAddr.referral_source_id
      : null;
  const { data: previousBookingPricing } =
    Object.keys(pricingMeta).length === 0
      ? await admin
          .from("bookings")
          .select(
            "subtotal, discount_amount, promotion_discount_amount, membership_discount_amount, tax_amount, tax_rate, service_fee_percentage, service_fee_amount, tip_amount, travel_fee, total_amount"
          )
          .eq("recurring_series_id", row.id)
          .order("scheduled_at", { ascending: false })
          .limit(1)
          .maybeSingle()
      : { data: null };
  const pricingSource = {
    ...((previousBookingPricing as Record<string, unknown> | null) ?? {}),
    ...pricingMeta,
  };
  const recurringSubtotal = Math.max(0, Number(pricingSource.subtotal ?? subtotal) || 0);
  let recurringTravelFee = Math.max(0, Number(pricingSource.travel_fee ?? 0) || 0);
  let recurringTravelBufferMinutes = 0;
  if (locationType === "at_home") {
    const lat =
      typeof addr === "object" && addr && "latitude" in addr
        ? Number((addr as { latitude?: number }).latitude)
        : NaN;
    const lng =
      typeof addr === "object" && addr && "longitude" in addr
        ? Number((addr as { longitude?: number }).longitude)
        : NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { error: "missing_address_coordinates" };
    }
    const quote = await calculateTravelFeeForHold(admin, row.provider_id, {
      latitude: lat,
      longitude: lng,
      line1:
        typeof addr === "object" && addr && "line1" in addr
          ? String((addr as { line1?: string }).line1)
          : undefined,
      city:
        typeof addr === "object" && addr && "city" in addr
          ? String((addr as { city?: string }).city)
          : undefined,
      country:
        typeof addr === "object" && addr && "country" in addr
          ? String((addr as { country?: string }).country)
          : undefined,
      postal_code:
        typeof addr === "object" && addr && "postal_code" in addr
          ? String((addr as { postal_code?: string }).postal_code)
          : undefined,
    });
    if (!quote.withinServiceArea) {
      return { error: "address_outside_service_area" };
    }
    recurringTravelFee = quote.travelFee;
    recurringTravelBufferMinutes = quote.bufferMinutes ?? 0;
  }

  const allowOverride = await canOverrideDoubleBooking(admin, row.provider_id);
  if (primaryStaffId && !allowOverride) {
    const conflict = await checkBookingConflict(
      admin,
      primaryStaffId,
      startAt,
      endAt,
      locationType === "at_home" ? recurringTravelBufferMinutes : 0,
    );
    if (conflict.hasConflict) {
      return { error: "slot_conflict" };
    }
  }
  const recurringTipAmount = Math.max(0, Number(pricingSource.tip_amount ?? 0) || 0);
  const recurringDiscountAmount = Math.max(0, Number(pricingSource.discount_amount ?? 0) || 0);
  const recurringPromotionDiscount = Math.max(
    0,
    Number(pricingSource.promotion_discount_amount ?? 0) || 0
  );
  const recurringMembershipDiscount = Math.max(
    0,
    Number(pricingSource.membership_discount_amount ?? 0) || 0
  );
  let recurringServiceFeeAmount = Math.max(
    0,
    Number(pricingSource.service_fee_amount ?? serviceFeeAmount) || 0
  );
  let recurringServiceFeePercentage = Math.max(
    0,
    Number(pricingSource.service_fee_percentage ?? serviceFeePercentage) || 0
  );
  if (zeroPortalPlatformFee) {
    recurringServiceFeeAmount = 0;
    recurringServiceFeePercentage = 0;
  }
  const recurringTaxAmount = Math.max(0, Number(pricingSource.tax_amount ?? taxAmount) || 0);
  const recurringTaxRate = Math.max(0, Number(pricingSource.tax_rate ?? taxRate) || 0);
  const effectiveRecurringTravelFee = locationType === "at_home" ? recurringTravelFee : 0;
  const previousTravelFee = Math.max(0, Number(pricingSource.travel_fee ?? 0) || 0);
  const netAfterRecurringDiscounts = Math.max(
    0,
    subtractMoney(
      subtractMoney(
        subtractMoney(recurringSubtotal, recurringDiscountAmount, currency),
        recurringPromotionDiscount,
        currency,
      ),
      recurringMembershipDiscount,
      currency,
    ),
  );
  recurringServiceFeePercentage = normalizePersistedServiceFeePercentage(
    recurringServiceFeeAmount,
    recurringServiceFeePercentage,
    [
      recurringSubtotal,
      netAfterRecurringDiscounts,
      addMoney(netAfterRecurringDiscounts, effectiveRecurringTravelFee, currency),
    ],
  );
  const frozenTotal = Number(pricingSource.total_amount ?? 0);
  const recurringTotalAmount = zeroPortalPlatformFee
    ? Math.max(
        0,
        sumMoney(
          currency,
          netAfterRecurringDiscounts,
          effectiveRecurringTravelFee,
          recurringTaxAmount,
          recurringTipAmount,
        ),
      )
    : Math.max(
        0,
        frozenTotal > 0
          ? frozenTotal + (effectiveRecurringTravelFee - previousTravelFee)
          : sumMoney(
              currency,
              netAfterRecurringDiscounts,
              effectiveRecurringTravelFee,
              recurringTaxAmount,
              recurringServiceFeeAmount,
              recurringTipAmount,
            ),
      );
  const bookingData: Record<string, unknown> = {
    customer_id: row.customer_id,
    provider_id: row.provider_id,
    /** Links this visit to `recurring_appointments` for list/detail queries (cron + RPC insert). */
    recurring_series_id: row.id,
    tenant_id: (providerRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
    booking_number: "",
    scheduled_at: scheduledAtLocal.toISOString(),
    location_type: locationType,
    location_id: locationType === "at_home" ? null : row.location_id,
    booking_source: bookingSource,
    referral_source_id: referralSourceId,
    address_line1:
      typeof addr === "object" && addr && "line1" in addr
        ? String((addr as { line1?: string }).line1)
        : null,
    address_city:
      typeof addr === "object" && addr && "city" in addr
        ? String((addr as { city?: string }).city)
        : null,
    address_country:
      typeof addr === "object" && addr && "country" in addr
        ? String((addr as { country?: string }).country)
        : null,
    address_postal_code:
      typeof addr === "object" && addr && "postal_code" in addr
        ? String((addr as { postal_code?: string }).postal_code)
        : null,
    address_latitude:
      typeof addr === "object" && addr && "latitude" in addr
        ? Number((addr as { latitude?: number }).latitude)
        : null,
    address_longitude:
      typeof addr === "object" && addr && "longitude" in addr
        ? Number((addr as { longitude?: number }).longitude)
        : null,
    subtotal: recurringSubtotal,
    discount_amount: recurringDiscountAmount,
    promotion_discount_amount: recurringPromotionDiscount,
    membership_discount_amount: recurringMembershipDiscount,
    tax_amount: recurringTaxAmount,
    tax_rate: recurringTaxRate,
    // F2-39: VAT treatment / number snapshot at time of sale.
    ...providerVatSnapshotColumns(providerVat),
    tip_amount: recurringTipAmount,
    total_amount: recurringTotalAmount,
    currency,
    status: dbStatus,
    payment_status: "pending",
    special_requests: row.notes || null,
    loyalty_points_earned: 0,
    travel_fee: effectiveRecurringTravelFee,
    platform_fee_percentage: recurringServiceFeePercentage,
    platform_fee_amount: recurringServiceFeeAmount,
    platform_fee_paid_by: zeroPortalPlatformFee ? null : "customer",
    service_fee_percentage: recurringServiceFeePercentage,
    service_fee_amount: recurringServiceFeeAmount,
    service_fee_paid_by: zeroPortalPlatformFee ? null : "customer",
  };
  const seriesPaymentMethod = (row as { payment_method?: string | null }).payment_method;
  if (seriesPaymentMethod === "cash") {
    bookingData.payment_provider = "cash";
  } else if (seriesPaymentMethod === "yoco_pos") {
    bookingData.payment_provider = "yoco";
  }
  // Recurring generation creates the appointment, not the money movement.
  // Leave payment pending until Paystack, wallet/gift-card settlement, or a
  // provider mark-paid action records a real booking_payments row. That row is
  // the single source of truth for finance ledger, reports, and payouts.

  const existingOccurrence = await admin
    .from("bookings")
    .select("id")
    .eq("recurring_series_id", row.id)
    .eq("scheduled_at", scheduledAtLocal.toISOString())
    .maybeSingle();
  if (existingOccurrence.error) {
    return { error: `occurrence_lookup_failed: ${existingOccurrence.error.message}` };
  }
  if (existingOccurrence.data?.id) {
    return { bookingId: String(existingOccurrence.data.id) };
  }

  let requiredResourceIds: string[] = [];
  if (pBookingServices.length > 0) {
    try {
      const { getRequiredResourcesForOffering } = await import("@/lib/resources/assignment");
      const resourceIds = new Set<string>();
      for (const line of pBookingServices) {
        const offeringId = line.offering_id as string | undefined;
        if (!offeringId) continue;
        const required = await getRequiredResourcesForOffering(admin, offeringId, locationType);
        for (const resourceId of required) resourceIds.add(resourceId);
      }
      requiredResourceIds = [...resourceIds];
    } catch (resourceErr) {
      console.warn("[recurring] resource lookup skipped", resourceErr);
    }
  }

  if (primaryStaffId && !allowOverride) {
    const { data: bookingId, error: rpcError } = await admin.rpc("create_booking_with_locking", {
      p_booking_data: bookingData,
      p_booking_services: pBookingServices,
      p_staff_id: primaryStaffId,
      p_start_at: startAt.toISOString(),
      p_end_at: endAt.toISOString(),
      p_entitlement_id: null,
      p_entitlement_customer_id: null,
      p_resource_ids: requiredResourceIds.length > 0 ? requiredResourceIds : null,
      p_resource_start_at: requiredResourceIds.length > 0 ? startAt.toISOString() : null,
      p_resource_end_at: requiredResourceIds.length > 0 ? endAt.toISOString() : null,
    });

    if (rpcError) {
      const msg = (rpcError as { message?: string }).message ?? "";
      if (msg.includes("BOOKING_SLOT_CONFLICT")) {
        return { error: "slot_conflict" };
      }
      if (msg.includes("RESOURCE_CONFLICT")) {
        return { error: "resource_conflict" };
      }
      return { error: msg || "rpc_failed" };
    }
    if (!bookingId) {
      return { error: "rpc_no_id" };
    }

    await admin
      .from("bookings")
      .update({
        booking_source: bookingSource,
        referral_source_id: referralSourceId,
        tenant_id: (providerRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
        ...(bookingData.payment_provider ? { payment_provider: bookingData.payment_provider } : {}),
        // 10143 persists VAT on RPC insert; keep the patch so older DBs still snapshot.
        ...providerVatSnapshotColumns(providerVat),
      })
      .eq("id", bookingId as string);

    try {
      await insertRecurringBookingProductsAndAudit(
        admin,
        bookingId as string,
        productLines,
        addonLines,
        addonNameById,
        row,
        occurrenceDateYmd,
        recurringTotalAmount,
        currency,
      );
    } catch (lineErr) {
      await admin
        .from("bookings")
        .delete()
        .eq("id", bookingId as string);
      return {
        error: lineErr instanceof Error ? lineErr.message : "recurring_products_failed",
      };
    }

    return { bookingId: bookingId as string };
  }

  if (requiredResourceIds.length > 0) {
    try {
      const { checkResourceAvailability } = await import("@/lib/resources/assignment");
      const resourceCheck = await checkResourceAvailability(
        admin,
        requiredResourceIds,
        startAt,
        endAt,
      );
      if (!resourceCheck.available) {
        return { error: "resource_conflict" };
      }
    } catch (resourceErr) {
      console.warn("[recurring] resource pre-check skipped", resourceErr);
    }
  }

  const { data: inserted, error: bErr } = await admin
    .from("bookings")
    .insert(bookingData)
    .select("id")
    .single();

  if (bErr || !inserted) {
    return { error: bErr?.message || "insert_failed" };
  }

  const bookingId = (inserted as { id: string }).id;

  const bsRows = pBookingServices.map((s) => ({
    booking_id: bookingId,
    offering_id: s.offering_id,
    staff_id: s.staff_id,
    duration_minutes: s.duration_minutes,
    price: s.price,
    currency: s.currency,
    tax_snapshot: s.tax_snapshot,
    scheduled_start_at: s.scheduled_start_at,
    scheduled_end_at: s.scheduled_end_at,
  }));

  const { error: bsErr } = await admin.from("booking_services").insert(bsRows);
  if (bsErr) {
    await admin.from("bookings").delete().eq("id", bookingId);
    return { error: `booking_services_failed: ${bsErr.message}` };
  }

  if (requiredResourceIds.length > 0) {
    try {
      const { assignResourcesToBooking } = await import("@/lib/resources/assignment");
      await assignResourcesToBooking(
        admin,
        requiredResourceIds.map((resourceId) => ({
          booking_id: bookingId,
          resource_id: resourceId,
          scheduled_start_at: startAt.toISOString(),
          scheduled_end_at: endAt.toISOString(),
        })),
      );
    } catch (resourceErr) {
      await admin.from("bookings").delete().eq("id", bookingId);
      console.warn("[recurring] resource assignment failed", resourceErr);
      return { error: "resource_conflict" };
    }
  }

  try {
    await insertRecurringBookingProductsAndAudit(
      admin,
      bookingId,
      productLines,
      addonLines,
      addonNameById,
      row,
      occurrenceDateYmd,
      recurringTotalAmount,
      currency,
    );
  } catch (lineErr) {
    await admin.from("bookings").delete().eq("id", bookingId);
    return {
      error: lineErr instanceof Error ? lineErr.message : "recurring_products_failed",
    };
  }

  return { bookingId };
}

async function insertRecurringBookingProductsAndAudit(
  admin: SupabaseClient,
  bookingId: string,
  productLines: ProductLine[],
  addonLines: AddonLine[],
  addonNameById: Map<string, string>,
  row: SeriesRow,
  occurrenceDateYmd: string,
  totalAmount: number,
  currency: string,
): Promise<void> {
  if (addonLines.length > 0) {
    const { error } = await admin.from("booking_addons").insert(
      addonLines.map((addon) => ({
        booking_id: bookingId,
        addon_id: addon.addon_id,
        addon_name:
          addon.addon_name?.trim() ||
          addonNameById.get(addon.addon_id) ||
          "Add-on",
        quantity: addon.quantity,
        price: addon.price,
        currency: addon.currency || currency,
      }))
    );
    if (error) {
      console.warn(`Failed to insert recurring booking add-ons for ${bookingId}:`, error);
    }
  }

  if (productLines.length > 0) {
    const { error } = await admin.from("booking_products").insert(
      productLines.map((product) => ({
        booking_id: bookingId,
        product_id: product.product_id,
        product_variant_id: product.product_variant_id ?? null,
        quantity: product.quantity,
        unit_price: product.unit_price,
        total_price: product.total_price,
        staff_id: null,
      }))
    );
    if (error) {
      throw new Error(`recurring_booking_products_failed: ${error.message}`);
    } else {
      await syncAppointmentProductOrder(admin, bookingId);
    }
  }

  const { error: eventError } = await admin.from("booking_events").insert({
    booking_id: bookingId,
    event_type: "recurring_occurrence_created",
    event_data: {
      recurring_series_id: row.id,
      occurrence_date: occurrenceDateYmd,
      payment_status: "pending",
      payment_collection: "not_collected_by_recurring_generator",
      preferred_payment_method: (row as { payment_method?: string | null }).payment_method ?? null,
      total_amount: totalAmount,
    },
  });
  if (eventError) {
    console.warn(`Failed to insert recurring booking audit event for ${bookingId}:`, eventError);
  }
}
