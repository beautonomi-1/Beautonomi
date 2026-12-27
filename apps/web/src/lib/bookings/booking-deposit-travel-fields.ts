/** Deposit-hold and travel-override columns returned on provider booking APIs. */
export function bookingDepositTravelFields(row: Record<string, unknown> | object) {
  const r = row as Record<string, unknown>;
  return {
    deposit_due_at: (r.deposit_due_at as string | null | undefined) ?? null,
    deposit_amount: r.deposit_amount != null && r.deposit_amount !== "" ? Number(r.deposit_amount) : null,
    deposit_required: Boolean(r.deposit_required),
    payment_option: (r.payment_option as string | null | undefined) ?? "full",
    travel_fee_quoted:
      r.travel_fee_quoted != null && r.travel_fee_quoted !== "" ? Number(r.travel_fee_quoted) : null,
    travel_fee_override_reason: (r.travel_fee_override_reason as string | null | undefined) ?? null,
    service_area_override: Boolean(r.service_area_override),
    service_area_override_reason: (r.service_area_override_reason as string | null | undefined) ?? null,
  };
}
