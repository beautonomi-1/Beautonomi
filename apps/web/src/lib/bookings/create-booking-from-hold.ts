/**
 * Create a booking from a consumed hold
 * Used by /api/public/booking-holds/[id]/consume
 */

import { SupabaseClient } from "@supabase/supabase-js";
import { determineAppointmentStatusFromDB } from "@/lib/provider-portal/appointment-settings";
import { canOverrideDoubleBooking, lockBookingServices } from "./conflict-check";
import { addMoney, computeVat, percentOf, sumMoney } from "@beautonomi/utils";
import { providerMoneyLocaleFromParts } from "@/lib/invoices/provider-money-locale";
import { providerVatSnapshotColumns, resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

export interface HoldConsumeInput {
  holdId: string;
  customerId: string;
  clientInfo: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    specialRequests?: string;
  };
  paymentMethod: "card" | "cash";
}

export interface CreateBookingFromHoldResult {
  bookingId: string;
  bookingNumber: string;
}

export async function createBookingFromHold(
  supabase: SupabaseClient,
  adminSupabase: SupabaseClient,
  hold: {
    id: string;
    provider_id: string;
    staff_id: string | null;
    booking_services_snapshot: any[];
    start_at: string;
    end_at: string;
    location_type: string;
    location_id: string | null;
    address_snapshot: any;
    metadata?: unknown;
  },
  input: HoldConsumeInput
): Promise<CreateBookingFromHoldResult> {
  const services = hold.booking_services_snapshot as Array<{
    offering_id: string;
    staff_id: string | null;
    duration_minutes: number;
    price: number;
    currency: string;
    scheduled_start_at: string;
    scheduled_end_at: string;
  }>;

  if (!services.length) {
    throw new Error("Hold has no services");
  }

  const staffId = hold.staff_id ?? services[0]?.staff_id;
  if (!staffId) {
    throw new Error("Staff ID required for booking");
  }

  const serviceCurrency = services[0]?.currency;
  const subtotal = services.reduce((sum, s) => addMoney(sum, Number(s.price || 0)), 0);

  // Load provider for tax/fee defaults
  const { data: provider, error: provErr } = await getSupabaseAdmin()
    .from("providers")
    .select("id, tenant_id, currency, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number, customer_fee_config_id, tips_enabled")
    .eq("id", hold.provider_id)
    .single();

  if (provErr || !provider) {
    throw new Error("Provider not found");
  }

  const providerCurrency = (provider as { currency?: string | null }).currency;
  const providerTenantId = (provider as { tenant_id?: string | null }).tenant_id ?? null;
  let tenantMoney: { default_currency?: string | null; default_timezone?: string | null } | null = null;
  if (
    providerTenantId &&
    !(serviceCurrency ?? "").trim() &&
    !(providerCurrency ?? "").trim()
  ) {
    const { data: tenant } = await getSupabaseAdmin()
      .from("tenants")
      .select("default_currency, default_timezone")
      .eq("id", providerTenantId)
      .maybeSingle();
    tenantMoney = tenant as { default_currency?: string | null; default_timezone?: string | null } | null;
  }
  const currency = providerMoneyLocaleFromParts(
    { currency: (serviceCurrency ?? "").trim() || providerCurrency },
    tenantMoney,
  ).currency;

  const providerVat = await resolveProviderVat(supabase, {
    ...(provider as object),
    tax_rate_override_percent: null,
  });
  if (providerVat.registered && providerVat.source === "none") {
    throw new Error("VAT rate is not configured for this provider");
  }
  const vatSplit = computeVat({
    baseAmount: subtotal,
    ratePercent: providerVat.ratePercent,
    inclusive: providerVat.inclusive,
    currency,
  });
  const taxAmount = providerVat.registered ? vatSplit.taxAmount : 0;
  const taxRate = providerVat.registered ? providerVat.ratePercent : 0;
  // F2-39: VAT treatment / number that applied at time of sale.
  const vatSnapshot = providerVatSnapshotColumns(providerVat);

  let serviceFeeAmount = 0;
  let serviceFeePercentage = 0;
  let usedFeeConfigId: string | null = null;

  if ((provider as any)?.customer_fee_config_id) {
    const { data: feeConfig } = await supabase
      .from("platform_fee_config")
      .select("id, fee_type, fee_percentage, fee_fixed_amount")
      .eq("id", (provider as any).customer_fee_config_id)
      .eq("is_active", true)
      .single();
    if (feeConfig) {
      usedFeeConfigId = feeConfig.id;
      if (feeConfig.fee_type === "percentage") {
        serviceFeePercentage = Number(feeConfig.fee_percentage || 0);
        serviceFeeAmount = percentOf(subtotal, serviceFeePercentage);
      } else {
        serviceFeeAmount = Number(feeConfig.fee_fixed_amount || 0);
      }
    }
  }

  // Fallback to platform_settings.payouts when no provider fee config (mirrors validate-booking.ts)
  if (serviceFeeAmount === 0 && !usedFeeConfigId) {
    const { data: platformRow } = await adminSupabase
      .from("platform_settings")
      .select("settings")
      .eq("is_active", true)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const payoutSettings = (platformRow?.settings as Record<string, any> | null)?.payouts as Record<string, any> | undefined;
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

  const holdMeta = (hold.metadata ?? {}) as { travel_fee?: unknown };
  const holdTravelFee = holdMeta.travel_fee == null ? NaN : Number(holdMeta.travel_fee);
  if (hold.location_type === "at_home" && !(Number.isFinite(holdTravelFee) && holdTravelFee >= 0)) {
    throw new Error("This house call booking is missing a valid travel quote. Please re-select your address.");
  }
  const quotedTravelFee = hold.location_type === "at_home" ? holdTravelFee : 0;
  const totalAmount = providerVat.inclusive
    ? sumMoney(subtotal, serviceFeeAmount, quotedTravelFee)
    : sumMoney(subtotal, taxAmount, serviceFeeAmount, quotedTravelFee);
  const appointmentStatus = await determineAppointmentStatusFromDB(adminSupabase, hold.provider_id, undefined, {
    bookingSource: "online",
  });

  const startAt = new Date(hold.start_at);
  const endAt = new Date(hold.end_at);

  // Re-check conflict before creating (slot may have been taken).
  // hold.end_at is the full reserved window (incl. trailing buffer from hold creation); do not add buffer again.
  const allowStaffOverlap = await canOverrideDoubleBooking(adminSupabase, hold.provider_id);
  if (!allowStaffOverlap) {
    const conflictResult = await lockBookingServices(supabase as any, staffId, startAt, endAt, 0);
    if (conflictResult.hasConflict) {
      throw new Error("This time slot is no longer available. Please select another time.");
    }
  }

  const bookingData: Record<string, any> = {
    customer_id: input.customerId,
    provider_id: hold.provider_id,
    status: appointmentStatus,
    location_type: hold.location_type,
    location_id: hold.location_id || null,
    scheduled_at: hold.start_at,
    subtotal,
    travel_fee: quotedTravelFee,
    service_fee_percentage: serviceFeePercentage,
    service_fee_amount: serviceFeeAmount,
    service_fee_paid_by: "customer",
    tip_amount: 0,
    tax_amount: taxAmount,
    tax_rate: taxRate,
    ...vatSnapshot,
    discount_amount: 0,
    promotion_discount_amount: 0,
    membership_discount_amount: 0,
    total_amount: totalAmount,
    currency: currency,
    payment_status: input.paymentMethod === "cash" ? "pending" : "pending",
    allow_double_booking: allowStaffOverlap,
    special_requests: input.clientInfo.specialRequests || null,
    loyalty_points_earned: 0,
  };

  if (hold.location_type === "at_home" && hold.address_snapshot) {
    const addr = hold.address_snapshot as any;
    bookingData.address_line1 = addr.line1 || addr.address_line1;
    bookingData.address_line2 = addr.line2 || addr.address_line2 || null;
    bookingData.address_city = addr.city || addr.address_city;
    bookingData.address_state = addr.state || addr.address_state || null;
    bookingData.address_country = addr.country || addr.address_country;
    bookingData.address_postal_code = addr.postal_code || addr.postalCode || null;
    bookingData.address_latitude = addr.latitude ?? addr.lat ?? null;
    bookingData.address_longitude = addr.longitude ?? addr.lng ?? null;
  }

  // Booking insert is SECURITY DEFINER RPC only (no `.from("bookings").insert` on user JWT).
  const { data: bookingId, error: rpcError } = await adminSupabase.rpc("create_booking_with_locking", {
    p_booking_data: bookingData,
    p_booking_services: services,
    p_staff_id: allowStaffOverlap ? null : staffId,
    p_start_at: allowStaffOverlap ? null : hold.start_at,
    p_end_at: allowStaffOverlap ? null : hold.end_at,
    p_entitlement_id: null,
    p_entitlement_customer_id: null,
  });

  if (rpcError) {
    const msg = (rpcError as { message?: string }).message ?? "";
    if (msg.includes("BOOKING_SLOT_CONFLICT")) {
      throw new Error("This time slot is no longer available. Please select another time.");
    }
    throw rpcError;
  }
  if (!bookingId) throw new Error("Failed to create booking");

  // 10143 persists VAT on RPC insert; keep the patch so older DBs still snapshot.
  const { error: vatSnapshotError } = await adminSupabase
    .from("bookings")
    .update(vatSnapshot)
    .eq("id", bookingId);
  if (vatSnapshotError) {
    console.error("[create-booking-from-hold] failed to write VAT snapshot:", vatSnapshotError);
  }

  const { data: booking } = await adminSupabase
    .from("bookings")
    .select("booking_number")
    .eq("id", bookingId)
    .single();

  return {
    bookingId,
    bookingNumber: (booking as any)?.booking_number || String(bookingId).slice(0, 8),
  };
}
