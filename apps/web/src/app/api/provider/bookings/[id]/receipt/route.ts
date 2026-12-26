import { addMoney, multiplyMoney } from "@beautonomi/utils";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { computeBookingReceiptFinancials } from "@/lib/receipts/build-booking-receipt";
import { buildBookingStatement } from "@/lib/receipts/build-booking-statement";
import { isBookingStatementV1Enabled } from "@/lib/feature-flags/booking-statement";
import { reportStatementMismatch } from "@/lib/receipts/statement-mismatch";

import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  notFoundResponse,
  forbiddenResponse,
  userHasProviderAccessAdmin,
} from "@/lib/supabase/api-helpers";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { parseReceiptDownloadToken } from "@/lib/receipts/receipt-download-token";
import { hasPermission } from "@/lib/auth/permissions";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";

/**
 * GET /api/provider/bookings/[id]/receipt
 *
 * Get booking receipt data for print/display.
 * Uses admin client to bypass RLS (especially users table) so provider can
 * see customer name/email on receipts. Ownership is verified in app code.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // §Provider-audit 2026-04: same auth issue as the customer-facing
    // receipt — the PDF sibling route sends a service-role Bearer which
    // `requireRoleInApi` cannot translate into a user. Accept the signed
    // `?token=` directly so mobile receipt downloads actually work.
    const url = new URL(request.url);
    const downloadToken = url.searchParams.get("token");
    let tokenUserId: string | null = null;
    if (downloadToken) {
      const parsed = parseReceiptDownloadToken(downloadToken, {
        kind: "provider_booking_receipt",
        subjectId: id,
      });
      if (!parsed) {
        return NextResponse.json(
          { error: "Signed download token is invalid or expired" },
          { status: 401 },
        );
      }
      tokenUserId = parsed.userId;
    }

    const supabaseAdmin = getSupabaseAdmin();

    let user: { id: string; role: string };
    if (tokenUserId) {
      const { data: userRow } = await supabaseAdmin
        .from("users")
        .select("id, role")
        .eq("id", tokenUserId)
        .maybeSingle();
      if (!userRow) {
        return NextResponse.json(
          { error: "Signed download token is invalid or expired" },
          { status: 401 },
        );
      }
      user = {
        id: userRow.id as string,
        role: (userRow.role as string) || "provider_owner",
      };
    } else {
      const authed = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);
      user = { id: authed.user.id, role: authed.user.role as string };
    }
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    // §Multi-provider staff 2026-04: never gate this read on
    // getProviderIdForUser() — that helper returns only the *first*
    // active provider_staff row, so a staff member who works for two
    // salons would get 404 on bookings for the other salon. Load by
    // booking id, then verify access against the row's provider_id.
    const { data: booking, error } = await supabaseAdmin
      .from("bookings")
      .select(
        `
        *,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone),
        locations:provider_locations(id, name, address_line1, address_line2, city, state, postal_code),
        providers:providers!bookings_provider_id_fkey(id, business_name, user_id, phone, receipt_prefix, receipt_next_number, receipt_header, receipt_footer),
        service_packages:package_id(id, name),
        group_bookings!bookings_group_booking_id_fkey(ref_number),
        booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          guest_name,
          tax_snapshot,
          offerings:offerings!booking_services_offering_id_fkey(id, title),
          staff:provider_staff(id, name)
        ),
        booking_products(
          id,
          product_id,
          product_variant_id,
          quantity,
          unit_price,
          total_price,
          products:products!booking_products_product_id_fkey(id, name, retail_price),
          product_variant:product_variants(id, option_values)
        ),
        booking_addons(
          id,
          addon_id,
          addon_name,
          quantity,
          price
        ),
        booking_payments(
          id,
          amount,
          payment_method,
          payment_provider,
          payment_provider_id,
          payment_provider_data,
          status,
          created_at
        ),
        additional_charges(
          id,
          description,
          amount,
          currency,
          status,
          refunded_amount,
          requested_at,
          paid_at
        ),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description
          )
        )
      `
      )
      .eq("id", id)
      .maybeSingle();

    if (error || !booking) {
      return notFoundResponse("Booking not found");
    }

    const bookingProviderId = (booking as { provider_id?: string | null }).provider_id;
    if (user.role !== "superadmin") {
      if (!bookingProviderId) {
        return forbiddenResponse("Invalid booking record");
      }
      const allowed = await userHasProviderAccessAdmin(
        supabaseAdmin,
        user.id,
        bookingProviderId,
      );
      if (!allowed) {
        return forbiddenResponse("You do not have access to this booking");
      }
    }
    if (bookingProviderId) {
      const scopeGate = await assertCalendarScopeAllowsBooking(
        supabaseAdmin,
        user.id,
        bookingProviderId,
        id,
        request,
      );
      if (scopeGate.allowed === false) return scopeGate.response;
    }

    const { repairUnpaidGroupTotalsForBooking } = await import(
      "@/lib/bookings/create-group-participant-booking"
    );
    if (await repairUnpaidGroupTotalsForBooking(supabaseAdmin, id).catch(() => false)) {
      const reloaded = await supabaseAdmin
        .from("bookings")
        .select(
          `
        *,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone),
        locations:provider_locations(id, name, address_line1, address_line2, city, state, postal_code),
        providers:providers!bookings_provider_id_fkey(id, business_name, user_id, phone, receipt_prefix, receipt_next_number, receipt_header, receipt_footer),
        service_packages:package_id(id, name),
        group_bookings!bookings_group_booking_id_fkey(ref_number),
        booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          guest_name,
          tax_snapshot,
          offerings:offerings!booking_services_offering_id_fkey(id, title),
          staff:provider_staff(id, name)
        ),
        booking_products(
          id,
          product_id,
          product_variant_id,
          quantity,
          unit_price,
          total_price,
          products:products!booking_products_product_id_fkey(id, name, retail_price),
          product_variant:product_variants(id, option_values)
        ),
        booking_addons(
          id,
          addon_id,
          addon_name,
          quantity,
          price
        ),
        booking_payments(
          id,
          amount,
          payment_method,
          payment_provider,
          payment_provider_data,
          payment_provider_id,
          status,
          created_at
        ),
        additional_charges(
          id,
          description,
          amount,
          currency,
          status,
          refunded_amount,
          requested_at,
          paid_at
        ),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description
          )
        )
      `,
        )
        .eq("id", id)
        .maybeSingle();
      if (reloaded.data) Object.assign(booking as object, reloaded.data);
    }

    const b = booking as any;
    const tenantRegion = b.tenant_id
      ? await getTenantRegionConfig(b.tenant_id as string)
      : null;
    const currencyFallback = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    const provider = b.providers || {};
    const providerOwnerId = typeof provider.user_id === "string" ? provider.user_id : null;
    let providerOwnerEmail = "";
    if (providerOwnerId) {
      const { data: ownerRow } = await supabaseAdmin
        .from("users")
        .select("email")
        .eq("id", providerOwnerId)
        .maybeSingle();
      providerOwnerEmail = (ownerRow as { email?: string | null } | null)?.email ?? "";
    }
    let loc = b.locations;
    if (!loc) {
      const { data: primaryLocation } = await supabaseAdmin
        .from("provider_locations")
        .select("id, name, address_line1, address_line2, city, state, postal_code")
        .eq("provider_id", bookingProviderId)
        .eq("is_active", true)
        .order("is_primary", { ascending: false })
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      loc = primaryLocation;
    }
    const customer = b.customers || {};

    let referralSourceName: string | null = null;
    if (b.referral_source_id) {
      const { data: referralSource } = await supabaseAdmin
        .from("referral_sources")
        .select("name")
        .eq("id", b.referral_source_id)
        .maybeSingle();
      referralSourceName = (referralSource as { name?: string } | null)?.name ?? null;
    }

    let groupParticipants: Array<{ participant_name?: string | null }> = [];
    if (b.group_booking_id) {
      const { data: participants } = await supabaseAdmin
        .from("booking_participants")
        .select("participant_name")
        .eq("group_booking_id", b.group_booking_id)
        .order("created_at", { ascending: true });
      groupParticipants = (participants ?? []) as Array<{ participant_name?: string | null }>;
    }

    // Build line items for invoice display (include guest_name for group bookings)
    const serviceItems = (b.booking_services || []).map((bs: any) => ({
      description: bs.guest_name ? `${bs.offerings?.title || "Service"} (${bs.guest_name})` : (bs.offerings?.title || "Service"),
      staff: bs.staff?.name || null,
      duration: bs.duration_minutes || null,
      quantity: 1,
      unit_price: bs.price || 0,
      total: bs.price || 0,
      // B14: forward the immutable tax snapshot stamped at booking creation
      // so the provider invoice renders the real VAT context applied to the
      // sale, even if the provider/platform tax rate has since changed.
      tax_snapshot: bs.tax_snapshot ?? null,
    }));

    const productItems = (b.booking_products || []).map((bp: any) => {
      const variantLabel = bp.product_variant?.option_values && typeof bp.product_variant.option_values === "object"
        ? ` · ${Object.values(bp.product_variant.option_values).join(" / ")}`
        : "";
      return {
        description: `${bp.products?.name || "Product"}${variantLabel}`,
        staff: null,
        duration: null,
        quantity: bp.quantity || 1,
        unit_price: bp.unit_price || bp.products?.retail_price || 0,
        total: bp.total_price || multiplyMoney(bp.unit_price || bp.products?.retail_price || 0, bp.quantity || 1),
      };
    });

    const addonItems = (b.booking_addons || []).map((ba: any) => ({
      description: ba.addon_name || "Add-on",
      staff: null,
      duration: null,
      quantity: ba.quantity || 1,
      unit_price: Number(ba.price || 0),
      total: multiplyMoney(Number(ba.price || 0), ba.quantity || 1),
    }));

    const items = [...serviceItems, ...addonItems, ...productItems];

    const linesSubtotal = items.reduce((s: number, i: any) => addMoney(s, i.total || 0), 0);
    const finances = computeBookingReceiptFinancials({
      row: b as Record<string, unknown>,
      linesSubtotal,
      booking_payments: b.booking_payments,
      additional_charges: b.additional_charges,
    });
    const {
      subtotal,
      tax: taxAmount,
      platformFee: platformFeeAmount,
      platformFeePercentage: platformFeePercentage,
      travelFee,
      tipAmount,
      discount: discountAmount,
      promotionDiscount: promotionDiscountAmount,
      membershipDiscount: membershipDiscountAmount,
      loyaltyDiscount: loyaltyDiscountAmount,
      loyaltyPointsUsed,
      rawPkgId: packageId,
      packageActuallyApplied,
      packageDiscount: packageDiscountAmount,
      discountTotal: discountTotalAmount,
      cancellationFee,
      totalFromRow: totalAmount,
      amountPaid,
      walletCredit,
      giftCardCredit,
      totalRefundedRow: totalRefunded,
      balanceDue,
    } = finances;
    const taxRate = Number(b.tax_rate || 0);
    const spJoin = b.service_packages as { id?: string | null; name?: string | null } | Array<{ id?: string | null; name?: string | null }> | null | undefined;
    const pkgJoined = Array.isArray(spJoin) ? spJoin[0] : spJoin;

    const additionalCharges = (b.additional_charges || []).map((ac: any) => ({
      id: ac.id,
      description: ac.description || "Additional charge",
      amount: Number(ac.amount || 0),
      currency: ac.currency || b.currency || currencyFallback,
      status: ac.status || "pending",
      requested_at: ac.requested_at || null,
      paid_at: ac.paid_at || null,
    }));

    const depositRequired = Boolean(b.deposit_required);
    const depositAmount = Number(b.deposit_amount || 0);
    const depositPercentage = Number(b.deposit_percentage || 0);
    const paymentOption = b.payment_option || "full";

    const receiptPrefix = provider.receipt_prefix || "REC";
    const receiptNextNumber = Number(provider.receipt_next_number || 1);
    const receiptHeader = provider.receipt_header || null;
    const receiptFooter = provider.receipt_footer || null;

    const receiptData = {
      invoice_number: b.booking_number || `${receiptPrefix}-${String(receiptNextNumber).padStart(4, "0")}`,
      status: b.status || null,
      package_id: packageActuallyApplied ? packageId : null,
      package_name: packageActuallyApplied ? (pkgJoined?.name ?? null) : null,
      group_booking_ref: (b as any).group_bookings?.ref_number || null,
      invoice_date: new Date(b.created_at || Date.now()).toLocaleDateString(),
      booking_date: b.scheduled_at
        ? new Date(b.scheduled_at).toLocaleDateString()
        : new Date(b.created_at).toLocaleDateString(),
      provider: {
        name: provider.business_name || "Provider",
        email: providerOwnerEmail,
        phone: provider.phone || "",
        address: {
          line1: loc?.address_line1 || "",
          line2: loc?.address_line2 || "",
          city: loc?.city || "",
          state: loc?.state || "",
          postal_code: loc?.postal_code || "",
        },
      },
      customer: {
        name: customer.full_name || "Customer",
        email: customer.email || "",
        phone: customer.phone || "",
      },
      items,
      subtotal: Math.max(0, subtotal),
      discount_amount: discountAmount,
      promotion_discount_amount: promotionDiscountAmount,
      membership_discount_amount: membershipDiscountAmount,
      loyalty_discount_amount: loyaltyDiscountAmount,
      loyalty_points_used: loyaltyPointsUsed,
      package_discount_amount: packageDiscountAmount,
      discount_total_amount: discountTotalAmount,
      discount_reason: b.discount_reason || null,
      travel_fee: travelFee,
      tax_amount: taxAmount,
      tax_rate: taxRate,
      platform_fee_amount: platformFeeAmount,
      platform_fee_percentage: platformFeePercentage,
      service_fee_amount: platformFeeAmount,
      service_fee_percentage: platformFeePercentage,
      tip_amount: tipAmount,
      cancellation_fee: cancellationFee,
      total_amount: totalAmount,
      currency: b.currency || currencyFallback,
      payment_status: b.payment_status || "pending",
      deposit_required: depositRequired,
      deposit_amount: depositAmount,
      deposit_percentage: depositPercentage,
      payment_option: paymentOption,
      location_type: b.location_type || "at_salon",
      service_address: b.address_line1
        ? {
            line1: b.address_line1,
            line2: b.address_line2 || "",
            city: b.address_city || "",
            state: b.address_state || "",
            postal_code: b.address_postal_code || "",
          }
        : null,
      amount_paid: amountPaid,
      wallet_amount: walletCredit,
      gift_card_amount: giftCardCredit,
      balance_due: balanceDue,
      // B14: expose aggregated refund total so the invoice can render a
      // "Refunded" line and compute net paid. `bookings.total_refunded` is
      // maintained by the finance ledger trigger (migration 490).
      total_refunded: totalRefunded,
      custom_offer: b.custom_offer || null,
      additional_charges: additionalCharges,
      transactions: b.booking_payments || [],
      notes: b.special_requests || null,
      referral_source_name: referralSourceName,
      booking_source: b.booking_source || null,
      group_participants: groupParticipants,
      receipt_header: receiptHeader,
      receipt_footer: receiptFooter,
    };

    const { data: refundRows } = await supabaseAdmin
      .from("booking_refunds")
      .select("id, amount, status, refund_method, additional_charge_id, reason, created_at")
      .eq("booking_id", id);

    const statement = buildBookingStatement({
      row: b as Record<string, unknown>,
      linesSubtotal,
      lines: items.map((it: { name?: string; description?: string; quantity?: number; total?: number }) => ({
        kind: "service" as const,
        name: String(it.name ?? it.description ?? "Service"),
        quantity: Number(it.quantity ?? 1),
        total: Number(it.total ?? 0),
      })),
      booking_payments: (b.booking_payments || []) as Array<Record<string, unknown>>,
      additional_charges: (b.additional_charges || []).map((ac: { id: string; description?: string; amount?: number; currency?: string; status?: string; refunded_amount?: number; requested_at?: string; paid_at?: string }) => ({
        id: ac.id,
        description: ac.description,
        amount: ac.amount,
        currency: ac.currency,
        status: ac.status,
        refunded_amount: Number(ac.refunded_amount ?? 0),
        requested_at: ac.requested_at,
        paid_at: ac.paid_at,
      })),
      booking_refunds: refundRows ?? [],
      currency: b.currency || currencyFallback,
    });
    reportStatementMismatch("provider_receipt", id, statement, {
      balance_due: balanceDue,
      amount_paid: amountPaid,
      total_refunded: totalRefunded,
    });

    return successResponse(
      redactBookingCustomerContact(
        { ...receiptData, statement, booking_statement_v1: isBookingStatementV1Enabled() },
        canViewClients,
      ),
    );
  } catch (error) {
    return handleApiError(error, "Failed to fetch receipt");
  }
}
