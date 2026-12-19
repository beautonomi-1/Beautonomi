import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { addMoney, subtractMoney, sumMoney } from "@beautonomi/utils";
import { isReceiptListedPaymentStatus } from "@/lib/bookings/apply-additional-charge-refund";
import {
  computeBookingReceiptFinancials,
  type BookingPaymentLike,
} from "./build-booking-receipt";
import { paymentStateLabel, paymentStateTone, type PaymentStateTone } from "./payment-state-labels";

export type BookingStatementLine = {
  id?: string;
  kind: "service" | "addon" | "product";
  name: string;
  quantity: number;
  total: number;
};

export type BookingStatementCharge = {
  id: string;
  description: string;
  amount: number;
  currency: string;
  status: string;
  refunded_amount: number;
  net_amount: number;
  requested_at?: string | null;
  paid_at?: string | null;
};

export type BookingStatementPayment = {
  id?: string;
  label: string;
  amount: number;
  status: string;
  created_at?: string | null;
  additional_charge_id?: string | null;
};

export type BookingStatementRefund = {
  id?: string;
  amount: number;
  status: string;
  refund_method?: string | null;
  additional_charge_id?: string | null;
  created_at?: string | null;
  reason?: string | null;
};

export type BookingStatementTotals = {
  subtotal: number;
  tax: number;
  platform_fee: number;
  platform_fee_percentage: number;
  travel_fee: number;
  tip_amount: number;
  membership_discount: number;
  promotion_discount: number;
  loyalty_discount: number;
  package_discount: number;
  discount_total: number;
  cancellation_fee: number;
  booking_total: number;
  charges_total: number;
  gross_paid: number;
  refunded: number;
  net_paid: number;
  balance_due: number;
};

export type BookingStatement = {
  currency: string;
  payment_status: string;
  payment_state_label: string;
  payment_state_tone: PaymentStateTone;
  lines: BookingStatementLine[];
  charges: BookingStatementCharge[];
  payments: BookingStatementPayment[];
  refunds: BookingStatementRefund[];
  totals: BookingStatementTotals;
  /** Serialized fingerprint for PDF cache keys */
  cache_fingerprint: string;
};

export type AdditionalChargeInput = {
  id: string;
  description?: string | null;
  amount?: number | null;
  currency?: string | null;
  status?: string | null;
  refunded_amount?: number | null;
  requested_at?: string | null;
  paid_at?: string | null;
};

export type BookingRefundInput = {
  id?: string;
  amount?: number | null;
  status?: string | null;
  refund_method?: string | null;
  additional_charge_id?: string | null;
  created_at?: string | null;
  reason?: string | null;
};

function formatPaymentLabel(method?: string | null, provider?: string | null): string {
  const m = String(method ?? "").toLowerCase();
  const p = String(provider ?? "").toLowerCase();
  if (m === "wallet" || p === "wallet") return "Wallet";
  if (m === "gift_card" || p === "gift_card") return "Gift card";
  if (m === "card" || m === "paystack" || m === "flutterwave") return "Card";
  if (m === "cash") return "Cash";
  if (m) return m.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return "Payment";
}

function resolveSubtotalWithDrift(
  storedSubtotal: number,
  linesSubtotal: number,
  bookingId?: string,
): number {
  if (linesSubtotal > 0 && Math.abs(storedSubtotal - linesSubtotal) > 0.01 && storedSubtotal > 0) {
    console.warn(
      `[booking-statement] subtotal drift booking=${bookingId ?? "?"} stored=${storedSubtotal} lines=${linesSubtotal}`,
    );
    try {
      // Server-only observability; booking id only, no personal data.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Sentry = require("@sentry/nextjs") as { captureMessage?: (msg: string, ctx?: unknown) => void };
      Sentry.captureMessage?.("booking_statement_subtotal_drift", {
        level: "warning",
        extra: { bookingId, storedSubtotal, linesSubtotal },
      });
    } catch {
      /* Sentry optional in unit tests */
    }
    return linesSubtotal;
  }
  if (linesSubtotal > 0) return linesSubtotal;
  return storedSubtotal;
}

function statementFingerprint(input: {
  bookingId?: string;
  totals: BookingStatementTotals;
  payment_status: string;
  charges: BookingStatementCharge[];
  payments: BookingStatementPayment[];
  refunds: BookingStatementRefund[];
  templateVersion: string;
}): string {
  const chargeSig = input.charges
    .map((c) => `${c.id}:${c.status}:${c.amount}:${c.refunded_amount}`)
    .join("|");
  const paySig = input.payments.map((p) => `${p.id ?? ""}:${p.amount}:${p.status}`).join("|");
  const refSig = input.refunds.map((r) => `${r.id ?? ""}:${r.amount}`).join("|");
  return [
    input.templateVersion,
    input.bookingId ?? "",
    input.payment_status,
    input.totals.booking_total,
    input.totals.gross_paid,
    input.totals.refunded,
    input.totals.balance_due,
    chargeSig,
    paySig,
    refSig,
  ].join("§");
}

export const RECEIPT_TEMPLATE_VERSION = "booking-statement-v1";

export function buildBookingStatement(input: {
  row: Record<string, unknown>;
  linesSubtotal: number;
  lines?: BookingStatementLine[];
  booking_payments?: (BookingPaymentLike & {
    id?: string;
    created_at?: string | null;
    payment_provider_data?: Record<string, unknown> | null;
    payment_provider_id?: string | null;
  })[];
  additional_charges?: AdditionalChargeInput[] | null;
  booking_refunds?: BookingRefundInput[] | null;
  currency?: string;
}): BookingStatement {
  const b = input.row;
  const bookingId = typeof b.id === "string" ? b.id : undefined;
  const currency =
    input.currency ?? (typeof b.currency === "string" ? b.currency : "ZAR");
  const paymentStatus = String(b.payment_status ?? "pending");

  const finances = computeBookingReceiptFinancials({
    row: {
      ...b,
      subtotal: resolveSubtotalWithDrift(
        b.subtotal != null ? Number(b.subtotal) : 0,
        input.linesSubtotal,
        bookingId,
      ),
    },
    linesSubtotal: input.linesSubtotal,
    booking_payments: Array.isArray(input.booking_payments) ? input.booking_payments : [],
    additional_charges: (Array.isArray(input.additional_charges) ? input.additional_charges : []).map((ac) => ({
      status: ac.status,
      amount: ac.amount,
    })),
  });

  const charges: BookingStatementCharge[] = (Array.isArray(input.additional_charges) ? input.additional_charges : []).map((ac) => {
    const amount = Number(ac.amount ?? 0);
    const refundedAmount = Number(ac.refunded_amount ?? 0);
    return {
      id: ac.id,
      description: ac.description?.trim() || "Additional charge",
      amount,
      currency: ac.currency ?? currency,
      status: String(ac.status ?? "pending"),
      refunded_amount: refundedAmount,
      net_amount: Math.max(0, subtractMoney(amount, refundedAmount)),
      requested_at: ac.requested_at ?? null,
      paid_at: ac.paid_at ?? null,
    };
  });

  const chargesTotal = charges
    .filter((c) => {
      const s = c.status.toLowerCase();
      return s === "paid" || s === "refunded" || s === "partially_refunded";
    })
    .reduce((sum, c) => addMoney(sum, c.amount), 0);

  const payments: BookingStatementPayment[] = (Array.isArray(input.booking_payments) ? input.booking_payments : [])
    .filter((p) => isReceiptListedPaymentStatus(p.status))
    .map((p) => {
      const data = (p as { payment_provider_data?: Record<string, unknown> }).payment_provider_data;
      const chargeId =
        (data?.additional_charge_id as string | undefined) ??
        (String((p as { payment_provider_id?: string }).payment_provider_id ?? "").includes(
          ":additional:",
        )
          ? String((p as { payment_provider_id?: string }).payment_provider_id).split(":additional:")[1]
          : null);
      return {
        id: (p as { id?: string }).id,
        label: formatPaymentLabel(p.payment_method, p.payment_provider),
        amount: Number(p.amount ?? 0),
        status: String(p.status ?? "completed"),
        created_at: (p as { created_at?: string }).created_at ?? null,
        additional_charge_id: chargeId ?? null,
      };
    });

  const refunds: BookingStatementRefund[] = (Array.isArray(input.booking_refunds) ? input.booking_refunds : [])
    .filter((r) => String(r.status ?? "").toLowerCase() === "completed")
    .map((r) => ({
      id: r.id,
      amount: Number(r.amount ?? 0),
      status: String(r.status ?? "completed"),
      refund_method: r.refund_method ?? null,
      additional_charge_id: r.additional_charge_id ?? null,
      created_at: r.created_at ?? null,
      reason: r.reason ?? null,
    }));

  const grossPaid = finances.amountPaid;
  const refunded = finances.totalRefundedRow;
  const netPaid = Math.max(0, subtractMoney(grossPaid, refunded));

  const balanceDue = finances.balanceDue;

  const totals: BookingStatementTotals = {
    subtotal: finances.subtotal,
    tax: finances.tax,
    platform_fee: finances.platformFee,
    platform_fee_percentage: finances.platformFeePercentage,
    travel_fee: finances.travelFee,
    tip_amount: finances.tipAmount,
    membership_discount: finances.membershipDiscount,
    promotion_discount: finances.promotionDiscount,
    loyalty_discount: finances.loyaltyDiscount,
    package_discount: finances.packageDiscount,
    discount_total: finances.discountTotal,
    cancellation_fee: finances.cancellationFee,
    booking_total: finances.totalFromRow,
    charges_total: chargesTotal,
    gross_paid: grossPaid,
    refunded,
    net_paid: netPaid,
    balance_due: balanceDue,
  };

  const stmt: BookingStatement = {
    currency,
    payment_status: paymentStatus,
    payment_state_label: paymentStateLabel(paymentStatus),
    payment_state_tone: paymentStateTone(paymentStatus),
    lines: input.lines ?? [],
    charges,
    payments,
    refunds,
    totals,
    cache_fingerprint: "",
  };

  stmt.cache_fingerprint = statementFingerprint({
    bookingId,
    totals,
    payment_status: paymentStatus,
    charges,
    payments,
    refunds,
    templateVersion: RECEIPT_TEMPLATE_VERSION,
  });

  return stmt;
}

export { isChargeOutstanding };