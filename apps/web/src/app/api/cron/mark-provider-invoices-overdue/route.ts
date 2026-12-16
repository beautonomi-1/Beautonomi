import { NextRequest, NextResponse } from "next/server";
import { verifyCronRequest } from "@/lib/cron-auth";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { runLockedCronRoute } from "@/lib/cron/locked-cron-route";
import { notifyProviderInvoiceOverdue } from "@/lib/notifications/notification-service";
import { addDays } from "date-fns";
import { formatDateYmd } from "@/lib/dates/provider-tz";
import { isInvoicePastDue, isProviderInvoicePayable } from "@/lib/invoices/provider-invoice-status";
import { excludeNonPayableInvoiceTypes } from "@/lib/invoices/provider-invoices-query";
import { providerInvoiceTodayYmd } from "@/lib/invoices/provider-money-locale";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const JOB_NAME = "mark-provider-invoices-overdue";

export async function GET(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
  }
  return runLockedCronRoute(JOB_NAME, () => runJob());
}

async function runJob() {
  const supabase = getSupabaseAdmin();
  const utcToday = new Date().toISOString().slice(0, 10);
  // Zones ahead of UTC can already be on the next calendar day.
  const fetchBefore = formatDateYmd(addDays(new Date(`${utcToday}T12:00:00.000Z`), 1), "UTC");
  const salonTodayByProvider = new Map<string, string>();

  const invoiceQuery = supabase
    .from("provider_invoices")
    .select(
      "id, provider_id, invoice_number, invoice_type, total_amount, amount_due, due_date, status, overdue_notified_at",
    )
    .in("status", ["sent", "partially_paid"])
    .lt("due_date", fetchBefore)
    .gt("amount_due", 0)
    .is("overdue_notified_at", null);
  const { data: rows, error } = await excludeNonPayableInvoiceTypes(invoiceQuery)
    .order("due_date", { ascending: true })
    .limit(500);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  let marked = 0;
  let notified = 0;

  for (const inv of rows ?? []) {
    const row = inv as {
      id: string;
      provider_id: string;
      invoice_number?: string;
      invoice_type?: string;
      total_amount?: number;
      amount_due?: number;
      due_date?: string;
      status?: string;
    };

    if (
      !isProviderInvoicePayable({
        invoice_type: row.invoice_type,
        status: row.status,
      })
    ) {
      continue;
    }

    let salonToday = salonTodayByProvider.get(row.provider_id);
    if (!salonToday) {
      salonToday = await providerInvoiceTodayYmd(supabase, row.provider_id);
      salonTodayByProvider.set(row.provider_id, salonToday);
    }
    if (!isInvoicePastDue(row.due_date, salonToday)) continue;

    const { error: updErr } = await supabase
      .from("provider_invoices")
      .update({
        status: "overdue",
        overdue_notified_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .in("status", ["sent", "partially_paid"]);

    if (updErr) continue;
    marked += 1;

    try {
      await notifyProviderInvoiceOverdue(row.provider_id, {
        invoice_number: String(row.invoice_number ?? ""),
        total_amount: Number(row.total_amount ?? 0),
        due_date: String(row.due_date ?? ""),
        amount_due: Number(row.amount_due ?? 0),
      });
      notified += 1;
    } catch (e) {
      console.error(`[${JOB_NAME}] notify failed`, row.id, e);
    }
  }

  return NextResponse.json({ ok: true, marked, notified, scanned: rows?.length ?? 0 });
}
