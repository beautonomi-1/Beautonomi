import type { SupabaseClient } from "@supabase/supabase-js";
import { addMoney, roundCurrency, subtractMoney } from "@beautonomi/utils";
import { applyAdditionalChargeRefundState } from "@/lib/bookings/apply-additional-charge-refund";

const SETTLED_CHARGE_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);
const REFUNDABLE_CHARGE_STATUSES = new Set(["paid", "partially_refunded"]);

type ChargeRow = {
  id: string;
  amount: number | string | null;
  status: string | null;
  refunded_amount: number | string | null;
  paid_at: string | null;
  created_at: string | null;
};

export type AdditionalChargeRefundAllocation = {
  chargeId: string;
  amount: number;
};

function chargeSortKey(row: ChargeRow): number {
  const at = Date.parse(row.paid_at ?? row.created_at ?? "");
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

/**
 * Attribute booking-level refunds to additional charges. Base booking money is
 * refunded first; only refunds beyond the base paid amount reach charges,
 * oldest charge first. State-derived, so re-running allocates nothing new.
 * Never throws.
 */
export async function allocateBookingRefundToAdditionalCharges(
  admin: SupabaseClient,
  input: { bookingId: string; refundId?: string | null },
): Promise<AdditionalChargeRefundAllocation[]> {
  const allocations: AdditionalChargeRefundAllocation[] = [];
  try {
    const { data: booking, error: bookingErr } = await admin
      .from("bookings")
      .select("id, total_paid, total_refunded, currency")
      .eq("id", input.bookingId)
      .maybeSingle();
    if (bookingErr || !booking) {
      if (bookingErr) console.warn("[allocateBookingRefundToAdditionalCharges] booking lookup failed:", bookingErr);
      return allocations;
    }
    const currency =
      String((booking as { currency?: string | null }).currency ?? "").trim().toUpperCase() || undefined;

    const { data: chargeRows, error: chargesErr } = await admin
      .from("additional_charges")
      .select("id, amount, status, refunded_amount, paid_at, created_at")
      .eq("booking_id", input.bookingId);
    if (chargesErr) {
      console.warn("[allocateBookingRefundToAdditionalCharges] charge lookup failed:", chargesErr);
      return allocations;
    }
    const settled = ((chargeRows ?? []) as ChargeRow[]).filter((c) =>
      SETTLED_CHARGE_STATUSES.has(String(c.status ?? "").toLowerCase()),
    );
    if (settled.length === 0) return allocations;

    let chargesPaid = 0;
    let chargesRefunded = 0;
    for (const c of settled) {
      chargesPaid = addMoney(chargesPaid, Math.max(0, Number(c.amount ?? 0)), currency);
      chargesRefunded = addMoney(chargesRefunded, Math.max(0, Number(c.refunded_amount ?? 0)), currency);
    }

    const totalPaid = Number((booking as { total_paid?: number | null }).total_paid ?? 0);
    const totalRefunded = Number((booking as { total_refunded?: number | null }).total_refunded ?? 0);
    const basePaid = Math.max(0, subtractMoney(totalPaid, chargesPaid, currency));
    const refundedBeyondBase = Math.max(0, subtractMoney(totalRefunded, basePaid, currency));
    let chargeRefundDue = roundCurrency(subtractMoney(refundedBeyondBase, chargesRefunded, currency), currency);
    if (chargeRefundDue <= 0.009) return allocations;

    // The RPC sums every completed refund linked to a charge, so a refund is
    // linked only when it belongs to that charge in full.
    let refundAmount: number | null = null;
    if (input.refundId) {
      const { data: refundRow } = await admin
        .from("booking_refunds")
        .select("amount, status, additional_charge_id")
        .eq("id", input.refundId)
        .maybeSingle();
      const row = refundRow as { amount?: number | null; status?: string | null; additional_charge_id?: string | null } | null;
      if (row && row.status === "completed" && !row.additional_charge_id) {
        refundAmount = roundCurrency(Number(row.amount ?? 0), currency);
      }
    }

    const candidates = settled
      .filter((c) => REFUNDABLE_CHARGE_STATUSES.has(String(c.status ?? "").toLowerCase()))
      .sort((a, b) => {
        const diff = chargeSortKey(a) - chargeSortKey(b);
        if (diff !== 0) return diff;
        return Date.parse(a.created_at ?? "") - Date.parse(b.created_at ?? "") || 0;
      });

    for (const c of candidates) {
      if (chargeRefundDue <= 0.009) break;
      const alreadyRefunded = Math.max(0, Number(c.refunded_amount ?? 0));
      const remaining = subtractMoney(Math.max(0, Number(c.amount ?? 0)), alreadyRefunded, currency);
      if (remaining <= 0.009) continue;
      const allocate = roundCurrency(Math.min(remaining, chargeRefundDue), currency);
      const linkRefund = refundAmount != null && Math.abs(subtractMoney(refundAmount, allocate, currency)) <= 0.009;
      try {
        await applyAdditionalChargeRefundState(admin, {
          chargeId: c.id,
          bookingId: input.bookingId,
          refundId: linkRefund ? input.refundId : null,
          refundAmount: addMoney(alreadyRefunded, allocate, currency),
        });
        allocations.push({ chargeId: c.id, amount: allocate });
        chargeRefundDue = subtractMoney(chargeRefundDue, allocate, currency);
      } catch (applyErr) {
        console.warn("[allocateBookingRefundToAdditionalCharges] charge refund state failed:", {
          chargeId: c.id,
          bookingId: input.bookingId,
          error: applyErr,
        });
      }
    }
  } catch (err) {
    console.warn("[allocateBookingRefundToAdditionalCharges] allocation failed:", {
      bookingId: input.bookingId,
      refundId: input.refundId ?? null,
      error: err,
    });
  }
  return allocations;
}
