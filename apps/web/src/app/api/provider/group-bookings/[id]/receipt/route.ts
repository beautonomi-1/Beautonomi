import { NextRequest, NextResponse } from "next/server";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  notFoundResponse,
  forbiddenResponse,
  userHasProviderAccessAdmin,
} from "@/lib/supabase/api-helpers";
import { hasPermission, isProviderOwner } from "@/lib/auth/permissions";
import { assertCalendarScopeAllowsGroupBooking } from "@/lib/auth/calendar-scope";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { parseReceiptDownloadToken } from "@/lib/receipts/receipt-download-token";
import {
  groupPackageTotal,
  groupProductLineTotal,
} from "@/lib/bookings/group-booking-package-pricing";
import { subtractMoney, addMoney, multiplyMoney, computeCatalogPackageServiceDiscount } from "@beautonomi/utils";
import { isPaidBookingPaymentStatus } from "@/lib/payments/booking-payment-status";
import { isReceiptListedPaymentStatus } from "@/lib/bookings/apply-additional-charge-refund";
import { buildBookingStatement } from "@/lib/receipts/build-booking-statement";
import { isBookingStatementV1Enabled } from "@/lib/feature-flags/booking-statement";
import { sumProviderBookingLineSubtotal } from "@/lib/bookings/recompute-provider-booking-edit-totals";

type ParticipantRow = {
  id: string;
  booking_id?: string | null;
  participant_name?: string | null;
  participant_email?: string | null;
  participant_phone?: string | null;
  service_name?: string | null;
  price?: number | null;
  duration_minutes?: number | null;
  addons?: unknown;
};

type ChildBookingRow = {
  id: string;
  booking_number?: string | null;
  total_amount?: number | null;
  subtotal?: number | null;
  discount_amount?: number | null;
  promotion_discount_amount?: number | null;
  membership_discount_amount?: number | null;
  loyalty_discount_amount?: number | null;
  tax_amount?: number | null;
  travel_fee?: number | null;
  tip_amount?: number | null;
  platform_fee_amount?: number | null;
  service_fee_amount?: number | null;
  total_paid?: number | null;
  total_refunded?: number | null;
  wallet_amount?: number | null;
  gift_card_amount?: number | null;
  payment_status?: string | null;
  currency?: string | null;
  cancellation_fee?: number | null;
  customer?: { full_name?: string | null; email?: string | null; phone?: string | null } | null;
  booking_payments?: Array<{
    id?: string | null;
    amount?: number | null;
    status?: string | null;
    payment_method?: string | null;
    payment_provider?: string | null;
    paid_at?: string | null;
    created_at?: string | null;
    notes?: string | null;
  }> | null;
  booking_services?: Array<{ price?: number | null }> | null;
  booking_addons?: Array<{ price?: number | string | null; quantity?: number | string | null }> | null;
  booking_products?: Array<{
    quantity?: number | null;
    unit_price?: number | null;
    total_price?: number | null;
  }> | null;
};

function childLinesSubtotal(child: ChildBookingRow, fallbackCurrency: string): number {
  return sumProviderBookingLineSubtotal({
    servicePrices: (child.booking_services ?? []).map((row) => row.price),
    addons: child.booking_addons ?? [],
    productTotals: (child.booking_products ?? []).map((row) =>
      row.total_price ?? multiplyMoney(Number(row.unit_price ?? 0), Number(row.quantity ?? 1)),
    ),
    currency: child.currency || fallbackCurrency,
  });
}

type ProviderReceiptRow = {
  business_name?: string | null;
  user_id?: string | null;
  phone?: string | null;
  receipt_header?: string | null;
  receipt_footer?: string | null;
};

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function participantAddonSummary(addons: unknown): string | null {
  if (!Array.isArray(addons) || addons.length === 0) return null;
  const labels = addons
    .map((a) => {
      if (!a || typeof a !== "object") return null;
      const obj = a as Record<string, unknown>;
      return String(obj.name ?? obj.addon_name ?? obj.title ?? "").trim();
    })
    .filter(Boolean);
  return labels.length > 0
    ? labels.join(", ")
    : `${addons.length} add-on${addons.length === 1 ? "" : "s"}`;
}

function normalizeGroupBookingId(rawId: string): string {
  return rawId.startsWith("group:") ? rawId.slice("group:".length) : rawId;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: rawId } = await params;
    const id = normalizeGroupBookingId(rawId);
    const url = new URL(request.url);
    const token = url.searchParams.get("token");
    const admin = getSupabaseAdmin();

    let user: { id: string; role: string };
    if (token) {
      const parsed = parseReceiptDownloadToken(token, {
        kind: "provider_group_booking_receipt",
        subjectId: id,
      });
      if (!parsed) {
        return NextResponse.json(
          { error: "Signed download token is invalid or expired" },
          { status: 401 }
        );
      }
      const { data: userRow } = await admin
        .from("users")
        .select("id, role")
        .eq("id", parsed.userId)
        .maybeSingle();
      if (!userRow) {
        return NextResponse.json(
          { error: "Signed download token is invalid or expired" },
          { status: 401 }
        );
      }
      user = { id: userRow.id as string, role: (userRow.role as string) || "provider_owner" };
    } else {
      const authed = await requireRoleInApi(
        ["provider_owner", "provider_staff", "superadmin"],
        request
      );
      user = { id: authed.user.id, role: authed.user.role as string };
      const owner = await isProviderOwner(user.id, request);
      if (
        !owner &&
        user.role !== "superadmin" &&
        !(await hasPermission(user.id, "view_calendar", undefined, request))
      ) {
        return forbiddenResponse("You do not have permission to view group booking receipts");
      }
    }
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const { data: group, error } = await admin
      .from("group_bookings")
      .select(
        `
        *,
        service_packages:package_id(id, name, price, discount_percentage),
        booking_participants(id, booking_id, participant_name, participant_email, participant_phone, service_name, price, duration_minutes, addons)
      `
      )
      .eq("id", id)
      .maybeSingle();

    if (error || !group) {
      return notFoundResponse("Group booking not found");
    }

    const providerId = (group as { provider_id?: string | null }).provider_id;
    if (!providerId) return forbiddenResponse("Invalid group booking record");
    if (
      user.role !== "superadmin" &&
      !(await userHasProviderAccessAdmin(admin, user.id, providerId))
    ) {
      return forbiddenResponse("You do not have access to this group booking");
    }
    const scopeGate = await assertCalendarScopeAllowsGroupBooking(
      admin,
      user.id,
      providerId,
      id,
      request,
    );
    if (scopeGate.allowed === false) return scopeGate.response;

    const { repairUnpaidProviderGroupChildTotals } = await import(
      "@/lib/bookings/create-group-participant-booking"
    );
    await repairUnpaidProviderGroupChildTotals(admin, id).catch((repairErr) => {
      console.warn("[group receipt] unpaid total repair failed", repairErr);
    });

    const tenantRegion = (group as { tenant_id?: string | null }).tenant_id
      ? await getTenantRegionConfig((group as { tenant_id?: string }).tenant_id!)
      : null;
    const currency =
      (group as { currency?: string | null }).currency ||
      tenantRegion?.defaultCurrency ||
      LAST_RESORT_CURRENCY;

    const [{ data: providerRow }, { data: locationRow }] = await Promise.all([
      admin
        .from("providers")
        .select("id, business_name, user_id, phone, receipt_header, receipt_footer")
        .eq("id", providerId)
        .maybeSingle(),
      (group as any).location_id
        ? admin
            .from("provider_locations")
            .select("id, name, address_line1, address_line2, city, state, postal_code")
            .eq("id", (group as any).location_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    const provider = (providerRow || {}) as ProviderReceiptRow;
    let providerOwnerEmail = "";
    if (typeof provider.user_id === "string") {
      const { data: owner } = await admin
        .from("users")
        .select("email")
        .eq("id", provider.user_id)
        .maybeSingle();
      providerOwnerEmail = (owner as { email?: string | null } | null)?.email ?? "";
    }

    const participants = ((group as any).booking_participants || []) as ParticipantRow[];
    const participantBookingIds = participants
      .map((p) => p.booking_id)
      .filter(Boolean) as string[];

    const childBookingSelect = `
            id,
            booking_number,
            total_amount,
            subtotal,
            discount_amount,
            promotion_discount_amount,
            membership_discount_amount,
            loyalty_discount_amount,
            tax_amount,
            travel_fee,
            tip_amount,
            platform_fee_amount,
            service_fee_amount,
            total_paid,
            total_refunded,
            wallet_amount,
            gift_card_amount,
            payment_status,
            currency,
            cancellation_fee,
            customer:users!bookings_customer_id_fkey(full_name, email, phone),
            booking_payments(id, amount, status, payment_method, payment_provider, payment_provider_data, payment_provider_id, paid_at, created_at, notes),
            booking_services(price),
            booking_addons(price, quantity),
            booking_products(quantity, unit_price, total_price)
          `;

    const { data: childBookingsByGroup } = await admin
      .from("bookings")
      .select(childBookingSelect)
      .eq("group_booking_id", id);

    const childById = new Map<string, ChildBookingRow>();
    for (const row of (childBookingsByGroup ?? []) as ChildBookingRow[]) {
      childById.set(row.id, row);
    }

    if (participantBookingIds.length > 0) {
      const missingIds = participantBookingIds.filter((bid) => !childById.has(bid));
      if (missingIds.length > 0) {
        const { data: linkedExtras } = await admin
          .from("bookings")
          .select(childBookingSelect)
          .in("id", missingIds);
        for (const row of (linkedExtras ?? []) as ChildBookingRow[]) {
          childById.set(row.id, row);
        }
      }
    }

    const childRows = [...childById.values()];
    const childIds = childRows.map((row) => row.id);
    const [{ data: childCharges }, { data: childRefunds }] = childIds.length
      ? await Promise.all([
          admin
            .from("additional_charges")
            .select("id, booking_id, description, amount, currency, status, refunded_amount, requested_at, paid_at")
            .in("booking_id", childIds),
          admin
            .from("booking_refunds")
            .select("id, booking_id, amount, status, refund_method, additional_charge_id, reason, created_at")
            .in("booking_id", childIds),
        ])
      : [{ data: [] }, { data: [] }];
    const chargesByBooking = new Map<string, Array<Record<string, unknown>>>();
    for (const charge of childCharges ?? []) {
      const bookingId = String((charge as { booking_id?: string }).booking_id ?? "");
      const list = chargesByBooking.get(bookingId) ?? [];
      list.push(charge as Record<string, unknown>);
      chargesByBooking.set(bookingId, list);
    }
    const refundsByBooking = new Map<string, Array<Record<string, unknown>>>();
    for (const refund of childRefunds ?? []) {
      const bookingId = String((refund as { booking_id?: string }).booking_id ?? "");
      const list = refundsByBooking.get(bookingId) ?? [];
      list.push(refund as Record<string, unknown>);
      refundsByBooking.set(bookingId, list);
    }
    const statementsByBooking = new Map<string, ReturnType<typeof buildBookingStatement>>();
    for (const child of childRows) {
      statementsByBooking.set(
        child.id,
        buildBookingStatement({
          row: child as unknown as Record<string, unknown>,
          linesSubtotal: childLinesSubtotal(child, currency) || num(child.subtotal),
          booking_payments: (child.booking_payments ?? []) as Array<Record<string, unknown>>,
          additional_charges: (chargesByBooking.get(child.id) ?? []).map((ac) => ({
            id: String(ac.id),
            description: ac.description as string | undefined,
            amount: ac.amount as number | undefined,
            currency: ac.currency as string | undefined,
            status: ac.status as string | undefined,
            refunded_amount: ac.refunded_amount as number | undefined,
            requested_at: ac.requested_at as string | undefined,
            paid_at: ac.paid_at as string | undefined,
          })),
          booking_refunds: refundsByBooking.get(child.id) ?? [],
          currency: child.currency || currency,
        }),
      );
    }
    const participantTotal = participants.reduce((sum, p) => addMoney(sum, Math.max(0, num(p.price))), 0);
    const products = Array.isArray((group as any).products)
      ? ((group as any).products as any[])
      : [];
    const productTotal = products.reduce((sum, p) => addMoney(sum, groupProductLineTotal(p)), 0);
    const travelFee =
      (group as any).location_type === "at_home" ? Math.max(0, num((group as any).travel_fee)) : 0;
    const pkg = Array.isArray((group as any).service_packages)
      ? (group as any).service_packages[0]
      : (group as any).service_packages;
    const packageDiscount = pkg ? computeCatalogPackageServiceDiscount(pkg, participantTotal) : 0;
    const groupComputedTotal = groupPackageTotal({
      participantTotal,
      productTotal,
      travelFee,
      packageDiscount,
    });
    const groupTotal =
      (group as any).total_price != null
        ? Math.max(0, num((group as any).total_price))
        : groupComputedTotal;

    const childTotalAmount = childRows.reduce((sum, b) => addMoney(sum, num(b.total_amount)), 0);
    const taxAmount = childRows.reduce((sum, b) => addMoney(sum, num(b.tax_amount)), 0);
    const platformFeeAmount = childRows.reduce(
      (sum, b) => addMoney(sum, num(b.platform_fee_amount ?? b.service_fee_amount)),
      0
    );
    const childDiscountAmount = childRows.reduce((sum, b) => addMoney(sum, num(b.discount_amount)), 0);
    const amountPaid = childRows.reduce((sum, b) => {
      const paidViaRows = (b.booking_payments || [])
        .filter((p) => isReceiptListedPaymentStatus(p.status) || isPaidBookingPaymentStatus(p.status))
        .reduce((s, p) => addMoney(s, num(p.amount)), 0);
      const legacyWalletGift = Math.max(0, addMoney(num(b.wallet_amount), num(b.gift_card_amount)));
      return addMoney(sum, Math.max(paidViaRows, legacyWalletGift));
    }, 0);
    const totalRefunded = childRows.reduce((sum, b) => addMoney(sum, num(b.total_refunded)), 0);
    const baseTotal = childRows.length > 0 ? Math.max(childTotalAmount, groupTotal) : groupTotal;
    const netCollected = Math.max(0, subtractMoney(amountPaid, totalRefunded));
    /**
     * §Group-booking-audit 2026-05: an empty/estimate-only group has no
     * invoice yet — we still want callers to see what the projected total
     * is, but `balance_due` should be 0 (you cannot owe money on a session
     * that hasn't been billed). Surface the projected amount separately as
     * `estimated_session_amount` for the PDF/UI to render distinctly from a
     * real outstanding balance.
     */
    const isEstimateOnly = childRows.length === 0;
    const balanceDue = isEstimateOnly ? 0 : Math.max(0, subtractMoney(baseTotal, netCollected));
    const estimatedSessionAmount = isEstimateOnly ? Math.max(0, baseTotal) : 0;
    const paymentStatus =
      childRows.length === 0
        ? isEstimateOnly
          ? "not_invoiced"
          : "draft"
        : totalRefunded > 0 && amountPaid > 0 && totalRefunded >= amountPaid - 0.01
          ? "refunded"
          : totalRefunded > 0
            ? "partially_refunded"
            : balanceDue <= 0
              ? "paid"
              : childRows.some((b) => b.payment_status === "paid" || num(b.total_paid) > 0)
                ? "partial"
                : "pending";

    // §Group-booking-audit 2026-05 (receipt completeness): flat list of
    // booking_payments across all child bookings so the PDF can render a
    // proper "Payments" section showing method / when / amount per row.
    const paymentsAggregate: Array<{
      booking_number: string | null;
      participant_name: string | null;
      payment_method: string | null;
      payment_provider: string | null;
      amount: number;
      paid_at: string | null;
      status: string | null;
      notes: string | null;
    }> = [];
    for (const child of childRows) {
      const participantForBooking = participants.find((p) => p.booking_id === child.id);
      for (const payment of child.booking_payments || []) {
        if (!isReceiptListedPaymentStatus(payment.status) && !isPaidBookingPaymentStatus(payment.status)) continue;
        paymentsAggregate.push({
          booking_number: child.booking_number ?? null,
          participant_name: participantForBooking?.participant_name ?? null,
          payment_method: payment.payment_method ?? null,
          payment_provider: payment.payment_provider ?? null,
          amount: num(payment.amount),
          paid_at: payment.paid_at ?? payment.created_at ?? null,
          status: payment.status ?? null,
          notes: payment.notes ?? null,
        });
      }
    }
    paymentsAggregate.sort((a, b) => {
      const ta = a.paid_at ? Date.parse(a.paid_at) : 0;
      const tb = b.paid_at ? Date.parse(b.paid_at) : 0;
      return ta - tb;
    });

    const lineItems = participants.map((p, index) => {
      const child = p.booking_id ? childById.get(p.booking_id) : null;
      return {
        participant_id: p.id,
        booking_id: p.booking_id ?? null,
        booking_number: child?.booking_number ?? null,
        description: p.service_name || "Participant service",
        participant_name:
          p.participant_name || child?.customer?.full_name || `Participant ${index + 1}`,
        email: p.participant_email || child?.customer?.email || null,
        phone: p.participant_phone || child?.customer?.phone || null,
        duration_minutes: p.duration_minutes ?? null,
        addons_summary: participantAddonSummary(p.addons),
        service_amount: num(p.price),
        booking_total: child ? num(child.total_amount) : null,
        tax_amount: child ? num(child.tax_amount) : null,
        platform_fee_amount: child
          ? num(child.platform_fee_amount ?? child.service_fee_amount)
          : null,
        amount_paid: child
          ? Math.max(
              (child.booking_payments || [])
                .filter((payment) => isReceiptListedPaymentStatus(payment.status) || isPaidBookingPaymentStatus(payment.status))
                .reduce((sum, payment) => addMoney(sum, num(payment.amount)), 0),
              Math.max(0, addMoney(num(child.wallet_amount), num(child.gift_card_amount)))
            )
          : null,
        refunded: child ? num(child.total_refunded) : null,
        statement: child ? statementsByBooking.get(child.id) ?? null : null,
      };
    });

    return successResponse(redactBookingCustomerContact({
      receipt_kind: "group_booking_aggregate",
      ref_number: (group as any).ref_number || id,
      group_booking_id: id,
      title: (group as any).title || "Group booking",
      status: (group as any).status || "booked",
      scheduled_at: (group as any).scheduled_at || null,
      provider: {
        name: provider.business_name || "Provider",
        email: providerOwnerEmail,
        phone: provider.phone || "",
        receipt_header: provider.receipt_header || null,
        receipt_footer: provider.receipt_footer || null,
      },
      location: {
        type: (group as any).location_type || "at_salon",
        name: (locationRow as any)?.name || null,
        line1: (group as any).address_line1 || (locationRow as any)?.address_line1 || "",
        city: (group as any).address_city || (locationRow as any)?.city || "",
        state: (group as any).address_state || (locationRow as any)?.state || "",
        postal_code: (group as any).address_postal_code || (locationRow as any)?.postal_code || "",
      },
      package_id: (group as any).package_id || null,
      package_name: pkg?.name || null,
      settlement_basis:
        childRows.length > 0 ? "linked_participant_bookings" : "group_session_estimate",
      participant_count: participants.length,
      items: lineItems,
      payments: paymentsAggregate,
      products,
      subtotal: addMoney(participantTotal, productTotal),
      participant_services_total: participantTotal,
      products_total: productTotal,
      package_discount_amount: packageDiscount,
      linked_discount_amount: childDiscountAmount,
      travel_fee: travelFee,
      tax_amount: taxAmount,
      platform_fee_amount: platformFeeAmount,
      total_amount: childRows.length > 0 ? Math.max(childTotalAmount, groupTotal) : groupTotal,
      group_session_total: groupTotal,
      amount_paid: amountPaid,
      total_refunded: totalRefunded,
      net_paid: childRows.reduce((sum, child) => addMoney(sum, statementsByBooking.get(child.id)?.totals.net_paid ?? 0), 0),
      charges_total: childRows.reduce((sum, child) => addMoney(sum, statementsByBooking.get(child.id)?.totals.charges_total ?? 0), 0),
      statements: childRows.map((child) => statementsByBooking.get(child.id)).filter(Boolean),
      booking_statement_v1: isBookingStatementV1Enabled(),
      balance_due: balanceDue,
      estimated_session_amount: estimatedSessionAmount,
      is_estimate_only: isEstimateOnly,
      payment_status: paymentStatus,
      currency,
      notes: (group as any).notes || null,
      receipt_footer: provider.receipt_footer || null,
    }, canViewClients));
  } catch (error) {
    return handleApiError(error, "Failed to fetch group receipt");
  }
}
