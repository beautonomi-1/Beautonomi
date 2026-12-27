import type { SupabaseClient } from "@supabase/supabase-js";
import { computeDepositDue, formatMoney } from "@beautonomi/utils";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { dispatchTemplateNotification } from "@/lib/notifications/dispatch-template-notification";
import type { NotificationChannel } from "@/lib/notifications/onesignal";
import { formatBookingDate, formatBookingTime } from "@/lib/notifications/notification-service";

async function loadDepositHoldBooking(bookingId: string) {
  const { data } = await getSupabaseAdmin()
    .from("bookings")
    .select(
      `id, customer_id, tenant_id, currency, scheduled_at, deposit_due_at, deposit_amount,
       deposit_required, payment_option, total_amount, total_paid, total_refunded,
       booking_number, ref_number,
       provider:providers!bookings_provider_id_fkey(business_name, timezone)`,
    )
    .eq("id", bookingId)
    .maybeSingle();
  return data as {
    id: string;
    customer_id?: string | null;
    tenant_id?: string | null;
    currency?: string | null;
    scheduled_at?: string;
    deposit_due_at?: string | null;
    deposit_amount?: number | null;
    deposit_required?: boolean | null;
    payment_option?: string | null;
    total_amount?: number | null;
    total_paid?: number | null;
    total_refunded?: number | null;
    booking_number?: string | null;
    ref_number?: string | null;
    provider?: { business_name?: string | null; timezone?: string | null } | null;
  } | null;
}

export async function notifyDepositReminder(
  bookingId: string,
  channels: NotificationChannel[] = ["push", "email"],
): Promise<boolean> {
  const booking = await loadDepositHoldBooking(bookingId);
  if (!booking?.customer_id) return false;

  const currency = (booking.currency ?? "ZAR").toString();
  const effectivePaid = Math.max(
    0,
    Number(booking.total_paid ?? 0) - Number(booking.total_refunded ?? 0),
  );
  const depositDue = computeDepositDue({
    paymentOption: booking.payment_option,
    depositRequired: booking.deposit_required,
    depositAmount: Number(booking.deposit_amount ?? 0),
    covered: effectivePaid,
    outstanding: Number(booking.total_amount ?? 0),
    currency,
  });
  if (depositDue <= 0.01) return false;

  const tz = booking.provider?.timezone ?? null;
  const balanceAfter = Math.max(
    0,
    Number(booking.total_amount ?? 0) - Number(booking.deposit_amount ?? 0),
  );
  const variables = {
    provider_name: booking.provider?.business_name || "Provider",
    booking_date: formatBookingDate(booking.scheduled_at, tz),
    booking_time: formatBookingTime(booking.scheduled_at, tz),
    booking_number: booking.booking_number || booking.ref_number || booking.id,
    booking_id: booking.id,
    deposit_amount: formatMoney(depositDue, currency),
    deposit_due_at:
      booking.deposit_due_at != null
        ? `${formatBookingDate(booking.deposit_due_at, tz)} ${formatBookingTime(booking.deposit_due_at, tz)}`
        : "",
    balance_after_deposit: formatMoney(balanceAfter, currency),
    tenant_id: booking.tenant_id ?? "",
  };

  await dispatchTemplateNotification(
    "deposit_reminder",
    [booking.customer_id],
    variables,
    channels,
    { appType: "customer" },
  );
  return true;
}

/** Fire once when a deposit hold is satisfied but confirmation was not sent (e.g. cash / terminal). */
export async function notifyDepositConfirmed(
  admin: SupabaseClient,
  bookingId: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const { data: claimed } = await admin
    .from("bookings")
    .update({ deposit_confirm_notified_at: now })
    .eq("id", bookingId)
    .not("deposit_due_at", "is", null)
    .is("deposit_confirm_notified_at", null)
    .not("deposit_confirmed_at", "is", null)
    .select("id, tenant_id");

  if (!claimed?.length) return false;

  const { notifyBookingConfirmed, notifyProviderNewBooking } = await import(
    "@/lib/notifications/notification-service"
  );
  const { customerBookingChannels, providerBookingChannels } = await import(
    "@/lib/notifications/customer-booking-channels"
  );
  const tenantId =
    (claimed[0] as { tenant_id?: string | null }).tenant_id ?? null;
  await Promise.allSettled([
    notifyBookingConfirmed(bookingId, await customerBookingChannels(tenantId)),
    notifyProviderNewBooking(bookingId, await providerBookingChannels(tenantId)),
  ]);
  return true;
}