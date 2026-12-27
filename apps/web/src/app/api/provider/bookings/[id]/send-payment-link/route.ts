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
import { addMoney, computeDepositDue, isAwaitingDeposit, subtractMoney } from "@beautonomi/utils";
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
        status,
        deposit_due_at,
        deposit_required,
        deposit_amount,
        payment_option,
        additional_charges(id,amount,status,description),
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

    const effectivePaid = Math.max(
      0,
      subtractMoney(
        Number(booking.total_paid ?? 0),
        Number(booking.total_refunded ?? 0),
        linkCurrency,
      ),
    );
    const walletGiftCoverage = addMoney(
      Number(booking.wallet_amount ?? 0),
      Number(booking.gift_card_amount ?? 0),
      linkCurrency,
    );
    const covered = Math.max(effectivePaid, walletGiftCoverage);
    const depositDue = computeDepositDue({
      paymentOption: (booking as { payment_option?: string | null }).payment_option,
      depositRequired: (booking as { deposit_required?: boolean | null }).deposit_required,
      depositAmount: (booking as { deposit_amount?: number | null }).deposit_amount,
      covered,
      outstanding: baseOutstanding,
      currency: linkCurrency,
    });
    const requestDeposit =
      baseOutstanding > 0 && isAwaitingDeposit(booking) && depositDue > 0.01;
    const balanceAfterDeposit = requestDeposit
      ? Math.max(0, subtractMoney(baseOutstanding, depositDue, linkCurrency))
      : 0;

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
    const outstandingChargeRows = Array.isArray((booking as any).additional_charges)
      ? (booking as any).additional_charges.filter((charge: { status?: string; id?: string }) =>
          isChargeOutstanding(charge?.status),
        )
      : [];
    // Base balance first through pay-remaining; once the base is settled, unpaid charges
    // are paid on their own screen (pay-remaining never settles additional_charges rows).
    const singleCharge =
      baseOutstanding <= 0 && outstandingChargeRows.length === 1 && outstandingChargeRows[0]?.id
        ? (outstandingChargeRows[0] as { id: string; amount?: number; description?: string | null })
        : null;
    let paymentPath: string;
    let linkAmount: number;
    if (baseOutstanding > 0) {
      paymentPath = `/bookings/${bookingId}/pay`;
      linkAmount = requestDeposit ? depositDue : baseOutstanding;
    } else if (singleCharge) {
      paymentPath = `/account-settings/bookings/${bookingId}/pay-additional/${singleCharge.id}`;
      linkAmount = Number(singleCharge.amount ?? 0);
    } else {
      paymentPath = `/account-settings/bookings/${bookingId}?focus=additional_charge`;
      linkAmount = unpaidAdditionalCharges;
    }
    const paymentLink = `${appBase}${paymentPath}`;

    // Create notification for customer (will be sent via OneSignal)
    try {
      const { insertNotification } = await import("@/lib/notifications/insert-notification");
      const linkMessage = requestDeposit
        ? `Pay ${formatMoney(linkAmount)} deposit for booking ${bookingRef}. ${formatMoney(balanceAfterDeposit)} is due at the visit. Open: ${paymentLink}`
        : `Pay ${formatMoney(linkAmount)} for booking ${bookingRef}. Open: ${paymentLink}`;
      await insertNotification({
        user_id: booking.customer_id,
        type: "payment_link_sent",
        title: requestDeposit ? "Deposit payment link" : "Payment Link Ready",
        message: linkMessage,
        data: {
          booking_id: bookingId,
          booking_ref: bookingRef,
          amount: linkAmount,
          payment_link: paymentLink,
          delivery_method,
          ...(singleCharge ? { charge_id: singleCharge.id } : {}),
        },
        action_url: paymentPath,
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

        if (singleCharge) {
          // Charge template URL is the pay-additional screen, so push taps land on the charge.
          await sendTemplateNotification(
            "additional_charge_requested",
            [booking.customer_id],
            {
              charge_amount: formatMoney(linkAmount),
              charge_description: String(singleCharge.description ?? "Additional charge"),
              remaining_balance: formatMoney(amountDue),
              booking_number: String(bookingRef),
              booking_id: bookingId,
              charge_id: singleCharge.id,
            },
            channels,
            { appType: "customer", skipInApp: true, emailCtaPath: paymentPath },
          );
        } else {
          await sendTemplateNotification(
            "payment_pending",
            [booking.customer_id],
            {
              amount: formatMoney(linkAmount),
              booking_number: String(bookingRef),
              payment_method: "Paystack",
              booking_id: bookingId,
              payment_link: paymentLink,
              ...(requestDeposit && balanceAfterDeposit > 0.01
                ? { balance_after_deposit: formatMoney(balanceAfterDeposit) }
                : {}),
            },
            channels,
            // In-app bell row inserted manually above; skip template auto-insert.
            { appType: "customer", skipInApp: true, emailCtaPath: paymentPath }
          );
        }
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
