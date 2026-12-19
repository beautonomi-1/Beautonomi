import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * After a charge refund is recorded, update the charge row, linked payments,
 * and the refund's additional_charge_id. Idempotent: refunded_amount is the
 * sum of completed refunds linked to the charge.
 */
export async function applyAdditionalChargeRefundState(
  supabase: SupabaseClient,
  input: {
    chargeId: string;
    bookingId: string;
    refundId?: string | null;
    refundAmount: number;
  },
): Promise<{ status: string; refunded_amount: number }> {
  if (typeof supabase.rpc === "function") {
    const { data, error } = await supabase.rpc("apply_additional_charge_refund_state", {
      p_charge_id: input.chargeId,
      p_booking_id: input.bookingId,
      p_refund_id: input.refundId ?? null,
      p_refund_amount: input.refundAmount,
    });
    if (!error && data && typeof data === "object") {
      const row = data as { status?: string; refunded_amount?: number };
      if (row.status) {
        return {
          status: String(row.status),
          refunded_amount: Number(row.refunded_amount ?? 0),
        };
      }
    }
  }

  const { data: charge } = await supabase
    .from("additional_charges")
    .select("id, amount, status, refunded_amount")
    .eq("id", input.chargeId)
    .maybeSingle();

  if (!charge) {
    return { status: "paid", refunded_amount: 0 };
  }

  if (input.refundId) {
    await supabase
      .from("booking_refunds")
      .update({ additional_charge_id: input.chargeId })
      .eq("id", input.refundId);
  }

  const { data: linkedRefunds } = await supabase
    .from("booking_refunds")
    .select("amount, status")
    .eq("booking_id", input.bookingId)
    .eq("additional_charge_id", input.chargeId)
    .eq("status", "completed");

  const summed = (linkedRefunds ?? []).reduce((s, r) => s + Number(r.amount ?? 0), 0);
  const chargeAmount = Number(charge.amount ?? 0);
  const newRefundedTotal = Math.min(chargeAmount, Math.max(summed, Number(input.refundAmount ?? 0)));
  const chargeFullyRefunded = newRefundedTotal + 0.01 >= chargeAmount;
  const nextStatus = chargeFullyRefunded ? "refunded" : "partially_refunded";

  await supabase
    .from("additional_charges")
    .update({
      refunded_amount: newRefundedTotal,
      status: nextStatus,
      updated_at: new Date().toISOString(),
    })
    .eq("id", input.chargeId);

  const { data: payments } = await supabase
    .from("booking_payments")
    .select("id, status, payment_provider_data, payment_provider_id")
    .eq("booking_id", input.bookingId)
    .in("status", ["completed", "partially_refunded", "refunded"]);

  for (const p of payments ?? []) {
    const data = (p.payment_provider_data ?? {}) as { additional_charge_id?: string };
    const pid = String(p.payment_provider_id ?? "");
    if (data.additional_charge_id === input.chargeId || pid.includes(`:additional:${input.chargeId}`)) {
      const payStatus = chargeFullyRefunded ? "refunded" : "partially_refunded";
      if (String(p.status) !== payStatus) {
        await supabase
          .from("booking_payments")
          .update({ status: payStatus, updated_at: new Date().toISOString() })
          .eq("id", p.id);
      }
    }
  }

  return { status: nextStatus, refunded_amount: newRefundedTotal };
}

export function isReceiptListedPaymentStatus(status: unknown): boolean {
  const s = String(status ?? "").toLowerCase();
  return s === "completed" || s === "partially_refunded" || s === "refunded";
}