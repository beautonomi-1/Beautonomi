import type { SupabaseClient } from "@supabase/supabase-js";
import type { PayRunItem } from "./pay-run-engine";

const PAY_RUN_ITEM_WRITE_CHUNK = 100;

export type PayRunItemWriteRow = ReturnType<typeof payRunItemToInsertRow> & {
  notes?: string | null;
};

export function payRunItemToInsertRow(payRunId: string, item: PayRunItem) {
  return {
    pay_run_id: payRunId,
    staff_id: item.staffId,
    gross_pay: item.grossPay,
    commission_amount: item.commissionAmount,
    hourly_amount: item.hourlyAmount,
    salary_amount: item.salaryAmount,
    tips_amount: item.tipsAmount,
    manual_deductions: item.manualDeductions,
    tax_deduction: item.taxDeduction,
    uif_contribution: item.uifContribution,
    taxable_income: item.taxableIncome ?? null,
    net_pay: item.netPay,
    commission_clawback: item.commissionClawback ?? 0,
    carry_forward_in: item.carryForwardIn ?? 0,
    carry_forward_out: item.carryForwardOut ?? 0,
  };
}

export async function insertPayRunItemRows(admin: SupabaseClient, rows: PayRunItemWriteRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += PAY_RUN_ITEM_WRITE_CHUNK) {
    const { error } = await admin.from("provider_pay_run_items").insert(rows.slice(i, i + PAY_RUN_ITEM_WRITE_CHUNK));
    if (error) throw error;
  }
}

export async function upsertPayRunItemRows(admin: SupabaseClient, rows: PayRunItemWriteRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += PAY_RUN_ITEM_WRITE_CHUNK) {
    const { error } = await admin
      .from("provider_pay_run_items")
      .upsert(rows.slice(i, i + PAY_RUN_ITEM_WRITE_CHUNK), { onConflict: "pay_run_id,staff_id" });
    if (error) throw error;
  }
}
