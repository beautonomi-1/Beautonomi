import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import { assertProviderUserCanAccessBookingBranch } from "@/lib/provider-booking/booking-branch-access";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { bookingTenantMismatchResponse } from "@/lib/tenant/provider-matches-host";
import { getTenantMoneyFormatter } from "@/lib/money/tenant-intl-format";
import { addMoney } from "@beautonomi/utils";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { sumPendingWalletGiftBookingPayments } from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import {
  clearUncollectedProviderPortalPlatformFeeIfNeeded,
  type BookingFeeClearRow,
} from "@/lib/bookings/provider-booking-platform-fee";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";

/**
 * POST /api/provider/bookings/[id]/send-payment-link
 * 
 * Send payment link to customer via email or SMS
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check permission to process payments
    const permissionCheck = await requirePermission('process_payments', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);
    const supabaseAdmin = getSupabaseAdmin();
    const tenantId = await resolveTenantIdWithZaFallback(request);
    const { id: bookingId } = await params;
    const body = await request.json();

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, bookingId, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    // Validate input
    const { delivery_method } = body; // 'email', 'sms', or 'both'

    if (!delivery_method || !['email', 'sms', 'both'].includes(delivery_method)) {
      return errorResponse(
        "Valid delivery_method is required (email, sms, both)",
        "VALIDATION_ERROR",
        400
      );
    }

    // Verify booking exists and belongs to provider
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select(`
        id, 
        tenant_id,
        booking_number, 
        ref_number,
        total_amount,
        total_paid,
        total_refunded,
        wallet_amount,
        gift_card_amount,
        payment_status,
        currency,
        provider_id, 
        customer_id,
        location_id,
        additional_charges(amount,status),
        customers:users!bookings_customer_id_fkey(
          id, 
          full_name, 
          email, 
          phone
        ),
        providers(
          id,
          business_name
        )
      `)
      .eq("id", bookingId)
      .eq("provider_id", providerId)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const bookingMarketMismatch = bookingTenantMismatchResponse(
      tenantId,
      (booking as { tenant_id?: string | null }).tenant_id,
    );
    if (bookingMarketMismatch) return bookingMarketMismatch;

    // Feature gate: the booking payment-link method must be enabled for this tenant.
    const paymentLinkEnabled = await isFeatureEnabledServer(
      FEATURE_FLAG_KEYS.PAYMENT_LINK,
      (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
    );
    if (!paymentLinkEnabled) {
      return errorResponse("Payment link is disabled", "FEATURE_DISABLED", 403);
    }

    const { format: formatMoney } = await getTenantMoneyFormatter(
      (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
    );

    const branchAccess = await assertProviderUserCanAccessBookingBranch(
      supabaseAdmin,
      user.id,
      user.role,
      providerId,
      (booking as { location_id?: string | null }).location_id ?? null
    );
    if (branchAccess.allowed === false) {
      return errorResponse(branchAccess.message, "FORBIDDEN", 403);
    }

    const { data: bookingRowForClear } = await supabaseAdmin
      .from("bookings")
      .select(
        "id, booking_source, total_amount, total_paid, payment_status, payment_reference, platform_fee_amount, service_fee_amount, platform_fee_percentage, service_fee_percentage, platform_fee_paid_by, service_fee_paid_by, deposit_amount",
      )
      .eq("id", bookingId)
      .eq("provider_id", providerId)
      .maybeSingle();
    if (bookingRowForClear) {
      const feeClear = await clearUncollectedProviderPortalPlatformFeeIfNeeded(
        supabaseAdmin,
        bookingRowForClear as BookingFeeClearRow,
      );
      if (feeClear.cleared) {
        (booking as { total_amount?: number }).total_amount = Number(
          feeClear.booking.total_amount ?? booking.total_amount,
        );
      }
    }

    // Determine true outstanding. A booking can be payment_status='paid' on the
    // base service yet still owe additional charges added after an online payment
    // (e.g. a paid custom offer). Those must remain payable, so reject only when
    // nothing at all is owed.
    const linkCurrency = (booking as { currency?: string | null }).currency ?? undefined;
    const unpaidAdditionalCharges = Array.isArray((booking as any).additional_charges)
      ? (booking as any).additional_charges
          .filter((charge: any) => isChargeOutstanding(charge?.status))
          .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0), linkCurrency), 0)
      : 0;
    const pendingWalletGift = await sumPendingWalletGiftBookingPayments(supabaseAdmin, bookingId, linkCurrency);
    const baseOutstanding = computeBookingOutstandingDisplay({
      totalAmount: Number(booking.total_amount ?? 0),
      totalPaid: Number(booking.total_paid ?? 0),
      totalRefunded: Number(booking.total_refunded ?? 0),
      walletAmount: Number(booking.wallet_amount ?? 0),
      giftCardAmount: Number(booking.gift_card_amount ?? 0),
      unpaidAdditionalCharges: 0,
      paymentStatus: booking.payment_status,
      pendingWalletGiftAmount: pendingWalletGift,
      currency: linkCurrency,
    });
    const amountDue = computeBookingOutstandingDisplay({
      totalAmount: Number(booking.total_amount ?? 0),
      totalPaid: Number(booking.total_paid ?? 0),
      totalRefunded: Number(booking.total_refunded ?? 0),
      walletAmount: Number(booking.wallet_amount ?? 0),
      giftCardAmount: Number(booking.gift_card_amount ?? 0),
      unpaidAdditionalCharges,
      paymentStatus: booking.payment_status,
      pendingWalletGiftAmount: pendingWalletGift,
      currency: linkCurrency,
    });

    // Nothing owed (base settled and no unpaid add-ons) → nothing to send.
    if (amountDue <= 0) {
      return errorResponse(
        "Booking is already fully paid",
        "ALREADY_PAID",
        400
      );
    }

    type CustomerRow = { email?: string; phone?: string };
    type ProviderRow = { id?: string; business_name?: string };
    const customer = booking.customers as CustomerRow | null;
    const _provider = booking.providers as ProviderRow | null;
    const customerEmail = customer?.email;
    const customerPhone = customer?.phone;

    // Validate contact info based on delivery method
    if ((delivery_method === 'email' || delivery_method === 'both') && !customerEmail) {
      return errorResponse(
        "Customer email is required for email delivery",
        "VALIDATION_ERROR",
        400
      );
    }

    if ((delivery_method === 'sms' || delivery_method === 'both') && !customerPhone) {
      return errorResponse(
        "Customer phone number is required for SMS delivery",
        "VALIDATION_ERROR",
        400
      );
    }

    const appBase = (process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/$/, "");
    const bookingRef = booking.ref_number || booking.booking_number || bookingId.slice(0, 8).toUpperCase();
    // Route the customer to the correct pay surface:
    // - base balance outstanding → /bookings/[id]/pay (pay-remaining → Paystack)
    // - base settled but additional charges owed → booking detail, where each
    //   charge is paid via the dedicated additional-charge flow that settles the
    //   charge row, bumps total_amount, and posts provider_earnings. pay-remaining
    //   does NOT settle additional_charges rows, so it must not be used for them.
    const paymentLink =
      baseOutstanding > 0
        ? `${appBase}/bookings/${bookingId}/pay`
        : `${appBase}/account-settings/bookings/${bookingId}`;

    // Create notification for customer (will be sent via OneSignal)
    try {
      const { insertNotification } = await import("@/lib/notifications/insert-notification");
      await insertNotification({
        user_id: booking.customer_id,
        type: "payment_link_sent",
        title: "Payment Link Ready",
        message: `Pay ${formatMoney(amountDue)} for booking ${bookingRef}. Open: ${paymentLink}`,
        data: {
          booking_id: bookingId,
          booking_ref: bookingRef,
          amount: booking.total_amount,
          payment_link: paymentLink,
          delivery_method,
        },
        action_url: paymentLink,
      });

      // Send push notification via OneSignal using template
      try {
        const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
        const { customerBookingChannels } = await import(
          "@/lib/notifications/customer-booking-channels"
        );
        const tenantId = (booking as { tenant_id?: string | null }).tenant_id ?? null;
        let channels = await customerBookingChannels(tenantId);
        if (delivery_method !== "both" && delivery_method !== "email") {
          channels = channels.filter((c) => c !== "email");
        }
        if (delivery_method !== "both" && delivery_method !== "sms") {
          channels = channels.filter((c) => c !== "sms");
        }

        await sendTemplateNotification(
          "payment_pending",
          [booking.customer_id],
          {
            amount: formatMoney(amountDue),
            booking_number: String(bookingRef),
            payment_method: "Paystack",
            booking_id: bookingId,
            payment_link: paymentLink,
          },
          channels,
          // In-app bell row inserted manually above; skip template auto-insert.
          { appType: "customer", skipInApp: true }
        );
      } catch (pushError) {
        console.warn("OneSignal push notification failed:", pushError);
      }
    } catch (notifError) {
      console.warn("Failed to create payment link notification:", notifError);
    }

    // Log the action for debugging
    return successResponse({
      message: `Payment link sent successfully via ${delivery_method}`,
      payment_link: paymentLink,
      sent_to: redactBookingCustomerContact(
        {
          email: delivery_method === "email" || delivery_method === "both" ? customerEmail : null,
          phone: delivery_method === "sms" || delivery_method === "both" ? customerPhone : null,
        },
        canViewClients,
      ),
    });
  } catch (error) {
    return handleApiError(error, "Failed to send payment link");
  }
}
