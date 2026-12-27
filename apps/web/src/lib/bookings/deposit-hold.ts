import type { SupabaseClient } from "@supabase/supabase-js";
import { computeDepositDueAt, roundCurrency } from "@beautonomi/utils";

export async function applyDepositHold(
  admin: SupabaseClient,
  bookingId: string,
  dueAt: Date,
): Promise<boolean> {
  const { data, error } = await admin
    .from("bookings")
    .update({
      status: "pending",
      confirmed_at: null,
      deposit_due_at: dueAt.toISOString(),
    })
    .eq("id", bookingId)
    .eq("status", "confirmed")
    .eq("payment_status", "pending")
    .select("id");
  return !error && (data?.length ?? 0) === 1;
}

export function capDepositAmountToTotal(i: {
  depositAmount: number;
  totalAmount: number;
  currency?: string | null;
}): number {
  const total = Math.max(0, Number(i.totalAmount) || 0);
  const dep = Math.max(0, Number(i.depositAmount) || 0);
  if (total <= 0) return 0;
  return roundCurrency(Math.min(dep, total), i.currency ?? undefined);
}

export function nextDepositDueAtForReschedule(i: {
  scheduledAt: string;
  holdHours: number;
  now?: Date;
}): string | null {
  const scheduledAt = new Date(i.scheduledAt);
  if (Number.isNaN(scheduledAt.getTime())) return null;
  const dueAt = computeDepositDueAt({
    now: i.now ?? new Date(),
    scheduledAt,
    holdHours: i.holdHours,
  });
  return dueAt ? dueAt.toISOString() : null;
}