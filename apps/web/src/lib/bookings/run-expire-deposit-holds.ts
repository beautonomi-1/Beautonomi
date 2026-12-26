import type { SupabaseClient } from "@supabase/supabase-js";
import { computeDepositDue, isAwaitingDeposit } from "@beautonomi/utils";
import { cancelPendingBookingRequest } from "@/lib/bookings/cancel-pending-booking-request";
import {
  notifyDepositConfirmed,
  notifyDepositReminder,
} from "@/lib/notifications/deposit-hold-notifications";

const BATCH_LIMIT = 200;
const REMINDER_LEAD_MS = 3 * 60 * 60 * 1000;
const MIN_HOLD_FOR_REMINDER_MS = 6 * 60 * 60 * 1000;
const GATEWAY_GRACE_MS = 30 * 60 * 1000;

type DepositHoldRow = {
  id: string;
  customer_id?: string | null;
  deposit_due_at: string;
  deposit_reminder_sent_at?: string | null;
  created_at: string;
  payment_reference?: string | null;
  payment_provider?: string | null;
  tenant_id?: string | null;
  payment_option?: string | null;
  deposit_required?: boolean | null;
  deposit_amount?: number | null;
  total_amount?: number | null;
  total_paid?: number | null;
  total_refunded?: number | null;
  currency?: string | null;
  status?: string | null;
  deposit_confirmed_at?: string | null;
};

function gatewayLooksProcessing(provider: string | null, raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const body = raw as Record<string, unknown>;
  const data =
    body.data && typeof body.data === "object"
      ? (body.data as Record<string, unknown>)
      : body;
  const status = String(data.status ?? data.payment_status ?? "")
    .trim()
    .toLowerCase();
  if (provider === "stripe") {
    return status === "open" || status === "unpaid" || status === "processing";
  }
  if (provider === "flutterwave") {
    return status === "pending" || status === "processing";
  }
  return (
    status === "ongoing" ||
    status === "processing" ||
    status === "pending" ||
    status === "queued"
  );
}

async function pendingPaymentReferences(
  admin: SupabaseClient,
  bookingId: string,
  bookingReference: string | null | undefined,
): Promise<string[]> {
  const refs = new Set<string>();
  const bookingRef = String(bookingReference ?? "").trim();
  if (bookingRef) refs.add(bookingRef);

  const { data: pendingRows } = await admin
    .from("payments")
    .select("payment_provider_transaction_id")
    .eq("booking_id", bookingId)
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(8);

  for (const pending of pendingRows ?? []) {
    const ref = String(
      (pending as { payment_provider_transaction_id?: string | null }).payment_provider_transaction_id ??
        "",
    ).trim();
    if (ref) refs.add(ref);
  }
  return [...refs];
}

async function probeReference(
  admin: SupabaseClient,
  reference: string,
  tenantId: string | null | undefined,
): Promise<"settled" | "in_progress" | "unpaid" | "gateway_unreachable"> {
  try {
    const { verifyAndSettleOnlinePayment } = await import(
      "@/lib/payments/resolve-online-verify"
    );
    const probed = await verifyAndSettleOnlinePayment(
      { reference, tenantId: tenantId ?? null },
      admin,
    );
    if (probed.paid) {
      if (probed.provider === "paystack" && probed.paystackVerifyJson) {
        const { processSuccessfulPayment } = await import(
          "@/app/api/payments/webhook/_handlers/charge-success"
        );
        const verifyJson = probed.paystackVerifyJson as { data?: Record<string, unknown> };
        const chargeData = (verifyJson?.data ?? verifyJson) as Parameters<
          typeof processSuccessfulPayment
        >[0];
        if (chargeData && typeof chargeData === "object") {
          await processSuccessfulPayment(chargeData as never, admin);
        }
      }
      return "settled";
    }
    if (gatewayLooksProcessing(probed.provider, probed.paystackVerifyJson)) {
      return "in_progress";
    }
    return "unpaid";
  } catch {
    return "gateway_unreachable";
  }
}

async function probeOpenPayment(
  admin: SupabaseClient,
  row: DepositHoldRow,
): Promise<"settled" | "in_progress" | "unpaid" | "gateway_unreachable"> {
  const references = await pendingPaymentReferences(admin, row.id, row.payment_reference);
  if (references.length === 0) return "unpaid";

  let sawUnreachable = false;
  let sawInProgress = false;
  for (const reference of references) {
    const outcome = await probeReference(admin, reference, row.tenant_id);
    if (outcome === "settled") return "settled";
    if (outcome === "in_progress") sawInProgress = true;
    if (outcome === "gateway_unreachable") sawUnreachable = true;
  }
  if (sawInProgress) return "in_progress";
  if (sawUnreachable) return "gateway_unreachable";
  return "unpaid";
}

function depositStillOwed(row: DepositHoldRow): boolean {
  if (!isAwaitingDeposit(row)) return false;
  const due = computeDepositDue({
    paymentOption: row.payment_option,
    depositRequired: row.deposit_required,
    depositAmount: Number(row.deposit_amount ?? 0),
    covered: Math.max(0, Number(row.total_paid ?? 0) - Number(row.total_refunded ?? 0)),
    outstanding: Number(row.total_amount ?? 0),
    currency: row.currency,
  });
  return due > 0.01;
}

export type ExpireDepositHoldsResult = {
  confirmations_sent: number;
  reminders_sent: number;
  settled: number;
  waiting_gateway: number;
  expired: number;
  skipped: number;
};

export async function runExpireDepositHolds(
  admin: SupabaseClient,
  now = new Date(),
): Promise<ExpireDepositHoldsResult> {
  let confirmationsSent = 0;
  let remindersSent = 0;
  let settled = 0;
  let waitingGateway = 0;
  let expired = 0;
  let skipped = 0;

  const { data: confirmRows } = await admin
    .from("bookings")
    .select("id")
    .not("deposit_due_at", "is", null)
    .is("deposit_confirm_notified_at", null)
    .not("deposit_confirmed_at", "is", null)
    .limit(BATCH_LIMIT);

  for (const row of (confirmRows ?? []) as Array<{ id: string }>) {
    try {
      if (await notifyDepositConfirmed(admin, row.id)) confirmationsSent += 1;
    } catch (err) {
      console.warn("[expire-deposit-holds] confirm notify failed", row.id, err);
    }
  }

  const reminderCutoff = new Date(now.getTime() + REMINDER_LEAD_MS).toISOString();
  const { data: reminderCandidates } = await admin
    .from("bookings")
    .select("id, deposit_due_at, created_at, deposit_reminder_sent_at")
    .eq("status", "pending")
    .not("deposit_due_at", "is", null)
    .is("deposit_reminder_sent_at", null)
    .lte("deposit_due_at", reminderCutoff)
    .gt("deposit_due_at", now.toISOString())
    .limit(BATCH_LIMIT);

  for (const row of (reminderCandidates ?? []) as DepositHoldRow[]) {
    const holdMs =
      new Date(row.deposit_due_at).getTime() - new Date(row.created_at).getTime();
    if (holdMs < MIN_HOLD_FOR_REMINDER_MS) continue;
    try {
      const sent = await notifyDepositReminder(row.id);
      if (!sent) continue;
      await admin
        .from("bookings")
        .update({ deposit_reminder_sent_at: now.toISOString() })
        .eq("id", row.id)
        .is("deposit_reminder_sent_at", null);
      remindersSent += 1;
    } catch (err) {
      console.warn("[expire-deposit-holds] reminder failed", row.id, err);
    }
  }

  const { data: dueRows } = await admin
    .from("bookings")
    .select(
      `id, customer_id, deposit_due_at, created_at, deposit_reminder_sent_at,
       payment_reference, payment_provider, tenant_id, payment_option, deposit_required,
       deposit_amount, total_amount, total_paid, total_refunded, currency, status,
       deposit_confirmed_at`,
    )
    .eq("status", "pending")
    .not("deposit_due_at", "is", null)
    .lte("deposit_due_at", now.toISOString())
    .order("deposit_due_at", { ascending: true })
    .limit(BATCH_LIMIT);

  for (const row of (dueRows ?? []) as DepositHoldRow[]) {
    if (!depositStillOwed(row)) {
      skipped += 1;
      continue;
    }

    const probe = await probeOpenPayment(admin, row);
    if (probe === "settled") {
      settled += 1;
      continue;
    }
    if (probe === "in_progress") {
      waitingGateway += 1;
      continue;
    }
    if (probe === "gateway_unreachable") {
      const overdueMs = now.getTime() - new Date(row.deposit_due_at).getTime();
      if (overdueMs < GATEWAY_GRACE_MS) {
        waitingGateway += 1;
        continue;
      }
    }

    const outcome = await cancelPendingBookingRequest(admin, row.id, {
      reason: "deposit_unpaid",
      paymentStatus: "pending",
    });
    if (outcome.ok) expired += 1;
    else skipped += 1;
  }

  return {
    confirmations_sent: confirmationsSent,
    reminders_sent: remindersSent,
    settled,
    waiting_gateway: waitingGateway,
    expired,
    skipped,
  };
}