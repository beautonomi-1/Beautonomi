import type { SupabaseClient } from "@supabase/supabase-js";
import { expectedHostedCardAmountMajor } from "@/lib/bookings/verify-paystack-booking-charge";

type AmountRow = Parameters<typeof expectedHostedCardAmountMajor>[0] & {
  id: string;
  payment_reference?: string | null;
};

export async function issuedCheckoutAmountMajor(
  admin: SupabaseClient,
  row: AmountRow,
): Promise<number> {
  const reference = String(row.payment_reference ?? "").trim();
  if (reference) {
    const { data } = await admin
      .from("payments")
      .select("amount")
      .eq("booking_id", row.id)
      .eq("payment_provider_transaction_id", reference)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const issued = Number((data as { amount?: unknown } | null)?.amount ?? 0);
    if (issued > 0) return issued;
  }
  return expectedHostedCardAmountMajor(row);
}