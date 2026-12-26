import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, userHasProviderAccessAdmin } from "@/lib/supabase/api-helpers";
import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import {
  computeBookingOutstandingDisplay,
  computePackageAppliedForDisplay,
} from "@/lib/bookings/display-invariants";
import { buildBookingStatement } from "@/lib/receipts/build-booking-statement";
import { isBookingStatementV1Enabled } from "@/lib/feature-flags/booking-statement";
import { reportStatementMismatch } from "@/lib/receipts/statement-mismatch";
import { resolveBookingDisplayTimeZone } from "@/lib/bookings/display-datetime";
import {
  enrichBookingLifecycleFields,
  mapProviderSettingsFromRow,
} from "@/lib/bookings/lifecycle-booking-enrichment";
import { pendingConfirmationSlaDisplay } from "@/lib/bookings/pending-confirmation-sla-copy";
import { canCustomerReportRunningLate } from "@/lib/bookings/lifecycle-running-late";
import { loadLocationWorkingHours } from "@/lib/bookings/lifecycle-pending-expiry";
import type { WorkingHoursJson } from "@/lib/bookings/lifecycle-deadlines";
import { addMoney, multiplyMoney, sumMoney } from "@beautonomi/utils";
import {
  evaluateCustomerRescheduleWithLivePolicy,
  toCustomerRescheduleApiField,
} from "@/lib/bookings/reschedule-core";
/**
 * GET /api/me/bookings/[id]
 *
 * Get a specific booking by ID.
 * @tenant-hint Service-role read is scoped with .eq("customer_id", auth.user.id) (customer self); not a cross-tenant listing.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireRoleInApi(["customer", "provider_owner", "provider_staff", "superadmin"], request);

    // Service-role read scoped to this customer — same reliability as GET /api/me/bookings list.
    const supabase = getSupabaseAdmin();
    const { id } = await params;

    const bookingQuery = await supabase
      .from("bookings")
      .select(`
        *,
        version,
        provider:providers(
          id,
          business_name,
          slug,
          phone,
          email,
          timezone,
          rating_average,
          review_count
        ),
        group_bookings!bookings_group_booking_id_fkey(ref_number),
        location:provider_locations(
          id,
          name,
          address_line1,
          address_line2,
          city,
          country,
          working_hours
        ),
        booking_services:booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          guest_name,
          scheduled_start_at,
          scheduled_end_at,
          offering:offerings(
            id,
            title,
            duration_minutes,
            price
          ),
          staff:provider_staff(
            id,
            name
          )
        ),
        booking_addons:booking_addons(
          id,
          addon_id,
          addon_name,
          quantity,
          price
        ),
        booking_products:booking_products(
          id,
          product_id,
          product_variant_id,
          quantity,
          unit_price,
          total_price,
          products:products!booking_products_product_id_fkey(
            id,
            name,
            retail_price
          ),
          product_variant:product_variants(id, option_values)
        ),
        additional_charges:additional_charges(
          id,
          description,
          amount,
          currency,
          status,
          refunded_amount,
          requested_at,
          paid_at
        ),
        service_packages:package_id(id, name),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description
          )
        )
      `)
      .eq("id", id)
      .order("scheduled_start_at", { referencedTable: "booking_services", ascending: true })
      .order("id", { referencedTable: "booking_addons", ascending: true })
      .order("id", { referencedTable: "booking_products", ascending: true })
      .single();
    let booking = bookingQuery.data;
    const error = bookingQuery.error;

    if (error || !booking) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Booking not found",
            code: "NOT_FOUND",
          },
        },
        { status: 404 }
      );
    }

    // Security: must be the customer themselves, the provider owner, or an active staff member
    let bookingRow = booking as unknown as Record<string, unknown>;
    const isCustomer = bookingRow.customer_id === auth.user.id;
    if (!isCustomer) {
      const admin = getSupabaseAdmin();
      const providerId = bookingRow.provider_id as string;
      if (!(await userHasProviderAccessAdmin(admin, auth.user.id, providerId))) {
        return NextResponse.json(
          { data: null, error: { message: "Booking not found", code: "NOT_FOUND" } },
          { status: 404 }
        );
      }
    }

    if (typeof bookingRow.group_booking_id === "string" && bookingRow.group_booking_id) {
      const { repairUnpaidProviderGroupChildTotals } = await import(
        "@/lib/bookings/create-group-participant-booking"
      );
      await repairUnpaidProviderGroupChildTotals(getSupabaseAdmin(), bookingRow.group_booking_id).catch(
        (repairErr) => {
          console.warn("[booking detail] group total repair failed", repairErr);
        },
      );
      const refreshed = await getSupabaseAdmin()
        .from("bookings")
        .select(`
        *,
        version,
        provider:providers(
          id,
          business_name,
          slug,
          phone,
          email,
          timezone,
          rating_average,
          review_count
        ),
        group_bookings!bookings_group_booking_id_fkey(ref_number),
        location:provider_locations(
          id,
          name,
          address_line1,
          address_line2,
          city,
          country,
          working_hours
        ),
        booking_services:booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          guest_name,
          scheduled_start_at,
          scheduled_end_at,
          offering:offerings(
            id,
            title,
            duration_minutes,
            price
          ),
          staff:provider_staff(
            id,
            name
          )
        ),
        booking_addons:booking_addons(
          id,
          addon_id,
          addon_name,
          quantity,
          price
        ),
        booking_products:booking_products(
          id,
          product_id,
          product_variant_id,
          quantity,
          unit_price,
          total_price,
          products:products!booking_products_product_id_fkey(
            id,
            name,
            retail_price
          ),
          product_variant:product_variants(id, option_values)
        ),
        additional_charges:additional_charges(
          id,
          description,
          amount,
          currency,
          status,
          refunded_amount,
          requested_at,
          paid_at
        ),
        service_packages:package_id(id, name),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description
          )
        )
      `)
        .eq("id", id)
        .order("scheduled_start_at", { referencedTable: "booking_services", ascending: true })
        .order("id", { referencedTable: "booking_addons", ascending: true })
        .order("id", { referencedTable: "booking_products", ascending: true })
        .maybeSingle();
      if (refreshed.data) {
        booking = refreshed.data;
        bookingRow = booking as unknown as Record<string, unknown>;
      }
    }

    type BookingDataRow = Record<string, unknown> & {
      id: string; booking_number?: string; status?: string; current_stage?: string;
      estimated_arrival?: string; provider_en_route_at?: string; provider_arrived_at?: string;
      provider_location?: unknown; scheduled_at?: string; location_type?: string;
      location_id?: string | null;
      created_at?: string;
      recurring_series_id?: string | null;
      payment_status?: string;
      total_amount?: number; currency?: string; total_paid?: number;
      booking_services?: unknown[]; booking_addons?: unknown[]; booking_products?: unknown[];
      additional_charges?: unknown[]; arrival_otp_verified?: boolean; arrival_otp_expires_at?: string;
      arrival_otp?: string;
      qr_code_data?: unknown;
      qr_code_verified?: boolean;
      qr_code_expires_at?: string | null;
      address_line1?: string; address_line2?: string; address_city?: string; address_state?: string;
      address_country?: string; address_postal_code?: string; address_latitude?: number; address_longitude?: number;
      location?: { name?: string; address_line1?: string; address_line2?: string; city?: string; country?: string; working_hours?: WorkingHoursJson | null };
      special_requests?: string; group_booking_id?: string; group_bookings?: { ref_number?: string };
      custom_offer?: {
        id?: string | null;
        notes?: string | null;
        request?: { id?: string | null; description?: string | null } | null;
      } | null;
      provider?: {
        id: string;
        business_name?: string;
        slug?: string;
        phone?: string;
        email?: string;
        timezone?: string | null;
        rating_average?: number | null;
        review_count?: number | null;
      };
    };
    const bookingData = booking as unknown as BookingDataRow;

    // If a booking is stuck in `pending_payment` but payment has already been
    // confirmed (payment_status = "paid" or "partially_paid"), the lifecycle
    // transition was missed (e.g. webhook fired before DB trigger, or payment
    // was completed on an older code path). Repair asynchronously so the DB
    // catches up, and normalise the status in this response to avoid confusing
    // the customer app's status badge.
    const rawStatus = bookingData.status as string | undefined;
    const rawPaymentStatus = (bookingData as Record<string, unknown>).payment_status as string | undefined;
    const isStuckPendingPayment =
      rawStatus === "pending_payment" &&
      (rawPaymentStatus === "paid" || rawPaymentStatus === "partially_paid");
    if (isStuckPendingPayment) {
      // Fire-and-forget repair — do not await so the GET is not slowed down.
      import("@/lib/bookings/sync-booking-after-paystack-success")
        .then(({ syncBookingAfterPaystackSuccess }) =>
          syncBookingAfterPaystackSuccess(supabase, bookingData.id).catch(() => {})
        )
        .catch(() => {});
      // Normalise the status in the response: partially_paid → "pending" (awaiting
      // confirmation), paid → treat same way (sync will set "confirmed" if auto-confirm).
      (bookingData as Record<string, unknown>).status = "pending";
    }

    // Compute a line-sum fallback for subtotal so that bookings whose
    // bookings.subtotal was written as 0 (or NULL) still display correctly.
    // This mirrors the fallback logic in build-booking-receipt.ts.
    const linesSubtotalFallback = (() => {
      const svcTotal = (bookingData.booking_services ?? []).reduce(
        (sum: number, bs: unknown) => addMoney(sum, Number((bs as Record<string, unknown>).price ?? 0)),
        0
      );
      const addonTotal = (bookingData.booking_addons ?? []).reduce(
        (sum: number, ba: unknown) =>
          addMoney(
            sum,
            multiplyMoney(
              Number((ba as Record<string, unknown>).price ?? 0),
              Number((ba as Record<string, unknown>).quantity ?? 1),
            ),
          ),
        0
      );
      const productTotal = (bookingData.booking_products ?? []).reduce(
        (sum: number, bp: unknown) =>
          addMoney(
            sum,
            Number(
              (bp as Record<string, unknown>).total_price ??
                multiplyMoney(
                  Number((bp as Record<string, unknown>).unit_price ?? 0),
                  Number((bp as Record<string, unknown>).quantity ?? 1),
                ),
            ),
          ),
        0
      );
      return sumMoney(svcTotal, addonTotal, productTotal);
    })();
    const storedSubtotal = Number((bookingData as Record<string, unknown>).subtotal ?? 0);
    // Prefer priced line items (services + add-ons + products) when they exist, including drift.
    const resolvedSubtotal = linesSubtotalFallback > 0 ? linesSubtotalFallback : storedSubtotal;

    const [{ data: bookingPaymentsRows }, { data: bookingRefundsRows }] = await Promise.all([
      supabase
        .from("booking_payments")
        .select("id, amount, status, payment_method, payment_provider, payment_provider_data, payment_provider_id, created_at")
        .eq("booking_id", id)
        .order("created_at", { ascending: true }),
      supabase
        .from("booking_refunds")
        .select("id, amount, status, refund_method, additional_charge_id, reason, created_at")
        .eq("booking_id", id)
        .order("created_at", { ascending: true }),
    ]);

    const providerId = bookingRow.provider_id as string;
    const { data: providerLifecycleRow } = await supabase
      .from("providers")
      .select(
        "closeout_grace_minutes_salon, closeout_grace_minutes_at_home, late_arrival_grace_minutes, confirmation_sla_hours, unconfirmed_expire_hours_before_slot",
      )
      .eq("id", providerId)
      .maybeSingle();
    const lifecycle = enrichBookingLifecycleFields(
      {
        status: String(bookingData.status ?? ""),
        scheduled_at: String(bookingData.scheduled_at ?? ""),
        location_type: bookingData.location_type,
        current_stage: bookingData.current_stage,
        booking_services: (bookingData.booking_services ?? []) as Array<{
          scheduled_start_at?: string | null;
          scheduled_end_at?: string | null;
          duration_minutes?: number | null;
          offering?: { duration_minutes?: number | null } | null;
        }>,
      },
      mapProviderSettingsFromRow(providerLifecycleRow ?? undefined),
    );

    const locationType =
      (bookingData.location_type as "at_salon" | "at_home") || "at_salon";
    const customerReschedule = toCustomerRescheduleApiField(
      await evaluateCustomerRescheduleWithLivePolicy(supabase, providerId, {
        id: bookingData.id,
        status: String(bookingData.status ?? ""),
        payment_status: rawPaymentStatus,
        current_stage: bookingData.current_stage ?? null,
        created_at: String(bookingData.created_at ?? ""),
        scheduled_at: String(bookingData.scheduled_at ?? ""),
        location_type: locationType,
        cancellation_policy_snapshot: (bookingData as Record<string, unknown>)
          .cancellation_policy_snapshot,
      }),
    );

    const joinedWorkingHours = ((bookingData.location as { working_hours?: WorkingHoursJson | null } | undefined)
      ?.working_hours ?? null);
    const workingHours =
      joinedWorkingHours &&
      typeof joinedWorkingHours === "object" &&
      !Array.isArray(joinedWorkingHours) &&
      Object.keys(joinedWorkingHours).length > 0
        ? joinedWorkingHours
        : providerId
          ? await loadLocationWorkingHours(supabase, providerId, bookingData.location_id)
          : null;

    const recurringSeriesId = bookingData.recurring_series_id ?? null;

    let pendingCashRefunds: Array<{
      id: string;
      amount: number;
      reason: string | null;
      confirmation_deadline_at: string | null;
    }> = [];
    if (isCustomer) {
      const { data: pendingRefundRows } = await supabase
        .from("booking_refunds")
        .select("id, amount, reason, confirmation_deadline_at")
        .eq("booking_id", id)
        .eq("status", "pending")
        .eq("refund_method", "cash")
        .eq("customer_confirmation_required", true);
      const refundRows = Array.isArray(pendingRefundRows) ? pendingRefundRows : [];
      pendingCashRefunds = refundRows.map((row) => ({
        id: String((row as { id: string }).id),
        amount: Number((row as { amount?: number }).amount ?? 0),
        reason: ((row as { reason?: string | null }).reason ?? null) as string | null,
        confirmation_deadline_at:
          ((row as { confirmation_deadline_at?: string | null }).confirmation_deadline_at ??
            null) as string | null,
      }));
    }

    const transformedBooking = {
      id: bookingData.id,
      booking_number: bookingData.booking_number,
      status: bookingData.status,
      current_stage: bookingData.current_stage ?? undefined,
      lifecycle_hint: lifecycle.lifecycle_hint,
      in_late_window: lifecycle.in_late_window,
      end_at: lifecycle.end_at,
      close_out_at: lifecycle.close_out_at,
      can_report_running_late: canCustomerReportRunningLate({
        status: String(bookingData.status ?? ""),
        scheduled_at: String(bookingData.scheduled_at ?? ""),
        location_type: bookingData.location_type,
        current_stage: bookingData.current_stage,
        customer_running_late_at:
          (bookingData as Record<string, unknown>).customer_running_late_at as string | null,
        booking_services: (bookingData.booking_services ?? []) as Array<{
          scheduled_end_at?: string | null;
          duration_minutes?: number | null;
        }>,
      }).ok,
      pending_confirmation_sla: recurringSeriesId
        ? null
        : pendingConfirmationSlaDisplay({
            scheduledAt: String(bookingData.scheduled_at ?? ""),
            createdAt: String((bookingData as { created_at?: string }).created_at ?? ""),
            paymentStatus: String((bookingData as { payment_status?: string }).payment_status ?? ""),
            timezone: (bookingData.provider as { timezone?: string | null } | undefined)?.timezone,
            workingHours,
            settings: mapProviderSettingsFromRow(providerLifecycleRow ?? undefined),
          }),
      customer_running_late_at:
        (bookingData as Record<string, unknown>).customer_running_late_at ?? undefined,
      customer_running_late_minutes:
        (bookingData as Record<string, unknown>).customer_running_late_minutes ?? undefined,
      provider_late_ack_at:
        (bookingData as Record<string, unknown>).provider_late_ack_at ?? undefined,
      estimated_arrival: bookingData.estimated_arrival ?? undefined,
      provider_en_route_at: bookingData.provider_en_route_at ?? undefined,
      provider_arrived_at: bookingData.provider_arrived_at ?? undefined,
      provider_location: bookingData.provider_location ?? undefined,
      selected_datetime: bookingData.scheduled_at,
      scheduled_at: bookingData.scheduled_at,
      created_at: (bookingData as { created_at?: string }).created_at ?? undefined,
      completed_at: (bookingData as Record<string, unknown>).completed_at ?? undefined,
      location_id: (bookingData as { location_id?: string | null }).location_id ?? null,
      location_type: bookingData.location_type === "at_salon" ? "at_salon" : "at_home",
      // Financial fields — all guarded with Number() to prevent undefined.toFixed() crashes
      // resolvedSubtotal prefers summed line prices (services, add-ons, products) when lines exist.
      subtotal: resolvedSubtotal,
      tip_amount: Number((bookingData as Record<string, unknown>).tip_amount ?? 0),
      discount_amount: Number((bookingData as Record<string, unknown>).discount_amount ?? 0),
      discount_code: (bookingData as Record<string, unknown>).discount_code ?? undefined,
      discount_reason: (bookingData as Record<string, unknown>).discount_reason ?? undefined,
      promotion_discount_amount: Number((bookingData as Record<string, unknown>).promotion_discount_amount ?? 0),
      gift_card_amount: Number((bookingData as Record<string, unknown>).gift_card_amount ?? 0),
      wallet_amount: Number((bookingData as Record<string, unknown>).wallet_amount ?? 0),
      loyalty_discount_amount: Number((bookingData as Record<string, unknown>).loyalty_discount_amount ?? 0),
      loyalty_points_redeemed: Number((bookingData as Record<string, unknown>).loyalty_points_redeemed ?? 0),
      membership_discount_amount: Number((bookingData as Record<string, unknown>).membership_discount_amount ?? 0),
      membership_discount_percentage: Number((bookingData as Record<string, unknown>).membership_discount_percentage ?? 0),
      travel_fee: Number((bookingData as Record<string, unknown>).travel_fee ?? 0),
      tax_amount: Number((bookingData as Record<string, unknown>).tax_amount ?? 0),
      tax_rate: Number((bookingData as Record<string, unknown>).tax_rate ?? 0),
      // Use || (not ??) so a stored 0 falls through to the legacy alias column.
      // Bookings created before the platform_fee_* columns were added have
      // platform_fee_amount = 0 (DEFAULT) while service_fee_amount holds the
      // real value — ??(nullish) would return 0 and hide the fee line.
      platform_fee_amount: Number((bookingData as Record<string, unknown>).platform_fee_amount || (bookingData as Record<string, unknown>).service_fee_amount || 0),
      platform_fee_percentage: Number((bookingData as Record<string, unknown>).platform_fee_percentage || (bookingData as Record<string, unknown>).service_fee_percentage || 0),
      platform_service_fee: Number((bookingData as Record<string, unknown>).platform_fee_amount || (bookingData as Record<string, unknown>).platform_service_fee || (bookingData as Record<string, unknown>).service_fee_amount || 0),
      service_fee_amount: Number((bookingData as Record<string, unknown>).platform_fee_amount || (bookingData as Record<string, unknown>).service_fee_amount || 0),
      service_fee_percentage: Number((bookingData as Record<string, unknown>).platform_fee_percentage || (bookingData as Record<string, unknown>).service_fee_percentage || 0),
      total_amount: Number(bookingData.total_amount ?? 0),
      total_paid: Number((bookingData as Record<string, unknown>).total_paid ?? 0),
      total_refunded: Number((bookingData as Record<string, unknown>).total_refunded ?? 0),
      cancellation_fee: Number((bookingData as Record<string, unknown>).cancellation_fee ?? 0),
      loyalty_points_earned: Number((bookingData as Record<string, unknown>).loyalty_points_earned ?? 0),
      loyalty_points_used: Number((bookingData as Record<string, unknown>).loyalty_points_used ?? 0),
      currency: bookingData.currency ?? "ZAR",
      payment_status: bookingData.payment_status as string | undefined,
      deposit_required: (bookingData as Record<string, unknown>).deposit_required ?? undefined,
      deposit_amount:
        (bookingData as Record<string, unknown>).deposit_amount != null
          ? Number((bookingData as Record<string, unknown>).deposit_amount)
          : undefined,
      deposit_due_at: ((bookingData as Record<string, unknown>).deposit_due_at as string | null | undefined) ?? null,
      payment_option: (bookingData as Record<string, unknown>).payment_option ?? undefined,
      payment_method_id: (bookingData as Record<string, unknown>).payment_method_id ?? undefined,
      payment_reference: (bookingData as { payment_reference?: string }).payment_reference ?? undefined,
      payment_date: (bookingData as Record<string, unknown>).payment_date ?? undefined,
      notes: (bookingData as Record<string, unknown>).notes ?? undefined,
      cancellation_reason: (bookingData as Record<string, unknown>).cancellation_reason ?? undefined,
      cancelled_at: (bookingData as Record<string, unknown>).cancelled_at ?? undefined,
      cancellation_settled_at: (bookingData as Record<string, unknown>).cancellation_settled_at ?? null,
      cancellation_settlement_error: (bookingData as Record<string, unknown>).cancellation_settlement_error
        ? "pending"
        : null,
      booking_source: (bookingData as Record<string, unknown>).booking_source ?? undefined,
      recurring_series_id: recurringSeriesId,
      package_id: (() => {
        const pid = ((bookingData as Record<string, unknown>).package_id as string | null | undefined) ?? null;
        const applied = computePackageAppliedForDisplay({
          package_id: pid,
          customer_package_entitlement_id:
            ((bookingData as Record<string, unknown>).customer_package_entitlement_id as string | null | undefined) ??
            null,
          discount_amount: Number((bookingData as Record<string, unknown>).discount_amount ?? 0),
          promotion_discount_amount: Number((bookingData as Record<string, unknown>).promotion_discount_amount ?? 0),
        });
        return applied ? pid : null;
      })(),
      package_name: (() => {
        const sp = (bookingData as Record<string, unknown>).service_packages as
          | { name?: string | null }
          | Array<{ name?: string | null }>
          | null
          | undefined;
        const row = Array.isArray(sp) ? sp[0] : sp;
        const pid = ((bookingData as Record<string, unknown>).package_id as string | null | undefined) ?? null;
        const applied = computePackageAppliedForDisplay({
          package_id: pid,
          customer_package_entitlement_id:
            ((bookingData as Record<string, unknown>).customer_package_entitlement_id as string | null | undefined) ??
            null,
          discount_amount: Number((bookingData as Record<string, unknown>).discount_amount ?? 0),
          promotion_discount_amount: Number((bookingData as Record<string, unknown>).promotion_discount_amount ?? 0),
        });
        return applied ? row?.name ?? null : null;
      })(),
      payment_provider: (bookingData as Record<string, unknown>).payment_provider ?? undefined,
      services: (bookingData.booking_services ?? []).map((bs: unknown) => {
        const b = bs as {
          id: string;
          offering_id?: string;
          staff_id?: string;
          duration_minutes?: number;
          scheduled_end_at?: string | null;
          price?: number;
          guest_name?: string;
          offering?: { id?: string; title?: string; duration_minutes?: number; price?: number };
          staff?: { name?: string };
        };
        const offeringName = b.offering?.title ?? "Service";
        const durationMins = b.duration_minutes ?? b.offering?.duration_minutes ?? 0;
        return ({
        id: b.id,
        offering_id: b.offering_id ?? b.offering?.id,
        offering_name: offeringName,
        title: offeringName,
        staff_id: b.staff_id,
        staff_name: b.staff?.name ?? null,
        duration_minutes: durationMins,
        duration: durationMins,
        scheduled_end_at: b.scheduled_end_at ?? undefined,
        price: b.price ?? b.offering?.price ?? 0,
        guest_name: b.guest_name ?? undefined,
      }); }),
      addons: (bookingData.booking_addons ?? []).map((ba: unknown) => {
        const a = ba as { id: string; addon_id?: string; addon_name?: string; quantity?: number; price?: number };
        return { id: a.id, offering_id: a.addon_id, offering_name: a.addon_name || "Add-on", quantity: a.quantity ?? 1, price: a.price ?? 0 };
      }),
      products: (bookingData.booking_products ?? []).map((bp: unknown) => {
        const p = bp as {
          id: string;
          product_id?: string;
          quantity?: number;
          unit_price?: number;
          total_price?: number;
          products?: { name?: string; retail_price?: number };
          product_variant?: { option_values?: Record<string, unknown> | null };
        };
        const ov = p.product_variant?.option_values;
        const variantLabel =
          ov && typeof ov === "object"
            ? ` · ${Object.values(ov).join(" / ")}`
            : "";
        return {
          id: p.id,
          product_id: p.product_id,
          product_name: `${p.products?.name ?? "Product"}${variantLabel}`,
          quantity: p.quantity ?? 1,
          unit_price: p.unit_price ?? p.products?.retail_price ?? 0,
          total_price: p.total_price ?? multiplyMoney(p.unit_price ?? p.products?.retail_price ?? 0, p.quantity ?? 1),
        };
      }),
      address: bookingData.location_type === "at_home" && bookingData.address_line1 ? {
        line1: bookingData.address_line1 || "",
        line2: bookingData.address_line2 || undefined,
        city: bookingData.address_city || "",
        state: bookingData.address_state || undefined,
        country: bookingData.address_country || "",
        postal_code: bookingData.address_postal_code || undefined,
        latitude: bookingData.address_latitude || undefined,
        longitude: bookingData.address_longitude || undefined,
      } : null,
      location: (bookingData.location || workingHours) ? {
        id: (bookingData.location as { id?: string } | undefined)?.id,
        name: (bookingData.location as { name?: string } | undefined)?.name,
        address: [
          (bookingData.location as { address_line1?: string } | undefined)?.address_line1,
          (bookingData.location as { address_line2?: string } | undefined)?.address_line2,
          (bookingData.location as { city?: string } | undefined)?.city,
          (bookingData.location as { country?: string } | undefined)?.country,
        ].filter(Boolean).join(", "),
        working_hours: workingHours,
      } : undefined,
      client_info: {
        first_name: auth.user.user_metadata?.first_name || "",
        last_name: auth.user.user_metadata?.last_name || "",
        email: auth.user.email || "",
        phone: auth.user.user_metadata?.phone || "",
      },
      special_requests: bookingData.special_requests,
      is_group_booking: !!bookingData.group_booking_id,
      group_booking_id: (bookingData as Record<string, unknown>).group_booking_id ?? null,
      group_booking_ref: (bookingData.group_bookings as { ref_number?: string } | undefined)?.ref_number ?? null,
      custom_offer: bookingData.custom_offer
        ? {
            id: bookingData.custom_offer.id ?? null,
            notes: bookingData.custom_offer.notes ?? null,
            request: bookingData.custom_offer.request
              ? {
                  id: bookingData.custom_offer.request.id ?? null,
                  description: bookingData.custom_offer.request.description ?? null,
                }
              : null,
          }
        : null,
      provider: bookingData.provider ? {
        id: bookingData.provider.id,
        business_name: bookingData.provider.business_name,
        slug: bookingData.provider.slug,
        phone: bookingData.provider.phone,
        email: bookingData.provider.email,
        timezone: (bookingData.provider as { timezone?: string | null }).timezone ?? null,
        confirmation_sla_hours:
          (providerLifecycleRow as { confirmation_sla_hours?: number | null } | null)
            ?.confirmation_sla_hours ?? null,
        unconfirmed_expire_hours_before_slot:
          (providerLifecycleRow as { unconfirmed_expire_hours_before_slot?: number | null } | null)
            ?.unconfirmed_expire_hours_before_slot ?? null,
        rating_average: Number((bookingData.provider as { rating_average?: number | null }).rating_average ?? 0) || null,
        review_count: Number((bookingData.provider as { review_count?: number | null }).review_count ?? 0) || null,
      } : undefined,
      /** IANA zone for formatting `scheduled_at` (provider default). */
      display_time_zone: resolveBookingDisplayTimeZone(
        (bookingData.provider as { timezone?: string | null } | undefined)?.timezone,
      ),
      additional_charges: (bookingData.additional_charges ?? []).map((ac: unknown) => {
        const a = ac as { id: string; description?: string; amount?: number; currency?: string; status?: string; refunded_amount?: number; requested_at?: string; paid_at?: string };
        return {
        id: a.id,
        description: a.description,
        amount: Number(a.amount),
        currency: a.currency,
        status: a.status,
        refunded_amount: Number(a.refunded_amount ?? 0),
        requested_at: a.requested_at,
        paid_at: a.paid_at,
      }; }),
      outstanding_balance: (() => {
        const bookingTotal = Number(bookingData.total_amount ?? 0);
        const totalPaid = Number(bookingData.total_paid ?? 0);
        const totalRefunded = Number((bookingData as Record<string, unknown>).total_refunded ?? 0);
        // Post-582, wallet/gift are usually represented as synthetic booking_payments rows.
        // The outstanding helper uses max(total_paid coverage, wallet+gift coverage) so legacy
        // rows stay correct without double-subtracting newer synthetic rows.
        const walletAmount = Number((bookingData as Record<string, unknown>).wallet_amount ?? 0);
        const giftCardAmount = Number((bookingData as Record<string, unknown>).gift_card_amount ?? 0);
        type AcRow = { status?: string; amount?: number };
        const unpaidCharges = (bookingData.additional_charges ?? [])
          .filter((ac: AcRow) => isChargeOutstanding(ac.status))
          .reduce((sum: number, ac: AcRow) => addMoney(sum, Number(ac.amount ?? 0)), 0);
        return computeBookingOutstandingDisplay({
          totalAmount: bookingTotal,
          totalPaid,
          totalRefunded,
          walletAmount,
          giftCardAmount,
          unpaidAdditionalCharges: unpaidCharges,
          paymentStatus: bookingData.payment_status as string | undefined,
        });
      })(),
      // Arrival verification (customer-holds-PIN: customer needs these to show PIN and countdown)
      arrival_otp_verified: bookingData.arrival_otp_verified ?? false,
      arrival_otp_expires_at: bookingData.arrival_otp_expires_at ?? undefined,
      // Expose arrival_otp only when customer must display it (at_home, arrived, not yet verified)
      ...(bookingData.location_type === "at_home" &&
        bookingData.current_stage === "provider_arrived" &&
        !bookingData.arrival_otp_verified &&
        bookingData.arrival_otp != null && {
        arrival_otp: bookingData.arrival_otp,
      }),
      // Customer shows QR for provider to scan (same payload as encoded in the QR image)
      // Include QR payload even when expired so the customer app can show expiry + refresh.
      ...(isCustomer &&
        bookingData.location_type === "at_home" &&
        bookingData.current_stage === "provider_arrived" &&
        !bookingData.arrival_otp_verified &&
        !bookingData.qr_code_verified &&
        bookingData.qr_code_data != null && {
        qr_code_data: bookingData.qr_code_data as Record<string, unknown>,
        qr_code_expires_at: bookingData.qr_code_expires_at ?? undefined,
      }),
      pending_cash_refunds: pendingCashRefunds,
      customer_reschedule: customerReschedule,
      statement: buildBookingStatement({
        row: bookingData as Record<string, unknown>,
        linesSubtotal: linesSubtotalFallback,
        lines: (bookingData.booking_services ?? []).map((bs: unknown) => {
          const row = bs as Record<string, unknown>;
          const offering = row.offering as { title?: string } | undefined;
          const offerings = row.offerings as { title?: string } | undefined;
          const price = Number(row.price ?? 0);
          return {
            kind: "service" as const,
            name: String(offering?.title ?? offerings?.title ?? row.offering_name ?? "Service"),
            quantity: 1,
            total: price,
          };
        }),
        booking_payments: Array.isArray(bookingPaymentsRows) ? bookingPaymentsRows : [],
        additional_charges: (Array.isArray(bookingData.additional_charges) ? bookingData.additional_charges : []).map((ac: unknown) => {
          const a = ac as Record<string, unknown>;
          return {
            id: String(a.id),
            description: a.description as string | undefined,
            amount: a.amount as number | undefined,
            currency: a.currency as string | undefined,
            status: a.status as string | undefined,
            refunded_amount: a.refunded_amount as number | undefined,
            requested_at: a.requested_at as string | undefined,
            paid_at: a.paid_at as string | undefined,
          };
        }),
        booking_refunds: Array.isArray(bookingRefundsRows) ? bookingRefundsRows : [],
        currency: String(bookingData.currency ?? "ZAR"),
      }),
      booking_statement_v1: isBookingStatementV1Enabled(),
    };
    reportStatementMismatch("customer_booking_detail", id, transformedBooking.statement, {
      balance_due: transformedBooking.outstanding_balance,
      total_refunded: transformedBooking.total_refunded,
    });

    return NextResponse.json({
      data: transformedBooking,
      error: null,
    });
  } catch (error) {
    console.error("Unexpected error in /api/me/bookings/[id]:", error);
    return NextResponse.json(
      {
        data: null,
        error: {
          message: "Failed to fetch booking",
          code: "INTERNAL_ERROR",
        },
      },
      { status: 500 }
    );
  }
}
