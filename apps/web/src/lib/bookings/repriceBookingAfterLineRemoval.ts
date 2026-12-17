import type { SupabaseClient } from "@supabase/supabase-js";
import { multiplyMoney, roundCurrency, subtractMoney } from "@beautonomi/utils";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

/**
 * Reduce a booking's subtotal, tax and total after `booking_services` lines worth
 * `removedLineAmount` were deleted (group guest drop-off). Add-ons, products, fees,
 * tips and discounts already on the booking are left untouched; tax scales with the subtotal.
 */
export async function repriceBookingAfterLineRemoval(
  admin: SupabaseClient,
  bookingId: string,
  removedLineAmount: number,
): Promise<{ subtotal: number; taxAmount: number; totalAmount: number }> {
  const { data: booking, error } = await admin
    .from("bookings")
    .select("subtotal, tax_amount, total_amount, currency")
    .eq("id", bookingId)
    .maybeSingle();
  if (error) throw error;
  if (!booking) throw new Error(`Booking ${bookingId} not found`);

  const b = booking as {
    subtotal?: number | null;
    tax_amount?: number | null;
    total_amount?: number | null;
    currency?: string | null;
  };
  const currencyCode = String(b.currency ?? "").trim().toUpperCase();
  const currency = /^[A-Z]{3}$/.test(currencyCode) ? currencyCode : LAST_RESORT_CURRENCY;
  const oldSubtotal = Math.max(0, Number(b.subtotal ?? 0));
  const oldTax = Math.max(0, Number(b.tax_amount ?? 0));
  const oldTotal = Math.max(0, Number(b.total_amount ?? 0));
  const removed = Math.max(0, Math.min(roundCurrency(removedLineAmount, currency), oldSubtotal));

  const subtotal = subtractMoney(oldSubtotal, removed, currency);
  const taxAmount =
    oldSubtotal > 0 ? multiplyMoney(oldTax, subtotal / oldSubtotal, currency) : roundCurrency(oldTax, currency);
  const subtotalDrop = oldSubtotal - subtotal;
  const taxDrop = oldTax - taxAmount;
  const totalAmount = Math.max(0, oldTotal - subtotalDrop - taxDrop);

  const { error: updateErr } = await admin
    .from("bookings")
    .update({ subtotal, tax_amount: taxAmount, total_amount: totalAmount, updated_at: new Date().toISOString() })
    .eq("id", bookingId);
  if (updateErr) throw updateErr;

  return { subtotal, taxAmount, totalAmount };
}
