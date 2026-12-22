import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Atomically mark an additional charge paid (when applicable) and sync
 * bookings.additional_charges_amount + total_amount. Throws when the database rejects it.
 *
 * `alreadySettled` is false only for the single call that moved the charge to paid,
 * so that caller alone writes ledger rows for the settlement.
 */
export async function settleAdditionalChargeOnBooking(
  admin: SupabaseClient,
  bookingId: string,
  chargeId: string,
): Promise<{ alreadySettled: boolean }> {
  const { data, error } = await admin.rpc("settle_additional_charge_on_booking", {
    p_booking_id: bookingId,
    p_charge_id: chargeId,
  });
  if (error) {
    throw error;
  }
  const row = (data ?? {}) as { already_settled?: boolean };
  return { alreadySettled: row.already_settled === true };
}
