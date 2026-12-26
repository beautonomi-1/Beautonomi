import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrationsDir = join(process.cwd(), "..", "..", "supabase", "migrations");

function readMigration(name: string): string {
  return readFileSync(join(migrationsDir, name), "utf8");
}

describe("finance audit migrations (static contract)", () => {
  it("revokes wallet_credit_self from authenticated", () => {
    const sql = readMigration("929_revoke_wallet_credit_self.sql");
    expect(sql).toMatch(/REVOKE EXECUTE ON FUNCTION public\.wallet_credit_self/i);
    expect(sql).toMatch(/FROM authenticated/i);
  });

  it("defines create_booking_payment for service_role only", () => {
    const sql = readMigration("930_create_booking_payment_and_rls.sql");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_booking_payment/i);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.create_booking_payment/i);
    expect(sql).toMatch(/service_role/i);
  });

  it("creates payment_disputes with open status", () => {
    const sql = readMigration("931_payment_disputes.sql");
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.payment_disputes/i);
    expect(sql).toMatch(/'open'/);
  });

  it("removes user UPDATE on wallet_topups", () => {
    const sql = readMigration("935_wallet_topups_no_user_update.sql");
    expect(sql).toMatch(/DROP POLICY.*wallet topups/i);
  });

  it("backfills null refund_component on refund rows", () => {
    const sql = readMigration("936_refund_component_legacy_backfill.sql");
    expect(sql).toMatch(/refund_component = '_legacy'/);
    expect(sql).toMatch(/transaction_type = 'refund'/);
  });

  it("booking_payments RLS: providers SELECT only (no manage policy)", () => {
    const sql = readMigration("930_create_booking_payment_and_rls.sql");
    expect(sql).toMatch(/Providers can view own booking payments/);
    expect(sql).toMatch(/DROP POLICY IF EXISTS "Providers can manage own booking payments"/);
    expect(sql).toMatch(/create_booking_payment/);
  });

  it("999 fixes create_booking_payment status check and keeps service_role grant", () => {
    const sql = readMigration("999_fix_create_booking_payment_status_enum.sql");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_booking_payment/i);
    expect(sql).toMatch(/status::text IN \('cancelled', 'no_show'\)/);
    expect(sql).not.toMatch(/'refunded'.*INVALID_BOOKING_STATUS|status IN \('cancelled', 'refunded'/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.create_booking_payment/i);
    expect(sql).toMatch(/service_role/i);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.create_booking_payment/i);
    expect(sql).toMatch(/FROM authenticated/i);
  });

  it("10142 single booking-total formula, PayCloud UNIQUE, entitlement wrap (F2-13/F2-04/F2-46)", () => {
    const sql = readMigration("10142_booking_total_paycloud_entitlement.sql");
    expect(sql).toMatch(/paycloud_webhook_events_order_event_uidx/);
    expect(sql).toMatch(/COALESCE\(NEW\.tax_inclusive, true\)/);
    expect(sql).toMatch(/CASE WHEN v_inclusive THEN 0 ELSE COALESCE\(NEW\.tax_amount, 0\) END/);
    expect(sql).not.toMatch(/incl_discount_only/);
    expect(sql).toMatch(/FROM public\.get_provider_subscription_plan\(provider_id_param\)/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.provider_has_feature_access/);
  });

  it("10144 documents Yoco amount as BIGINT cents (F-05)", () => {
    const sql = readMigration("10144_yoco_amount_cents_comment.sql");
    expect(sql).toMatch(/COMMENT ON COLUMN public\.provider_yoco_payments\.amount/);
    expect(sql).toMatch(/BIGINT minor units/);
    expect(sql).toMatch(/yocoStoredAmountToMajor/);
    expect(sql).not.toMatch(/RENAME COLUMN amount TO amount_cents/);
  });

  it("10143 create_booking_with_locking persists tax_inclusive on insert (F2-13)", () => {
    const sql = readMigration("10143_create_booking_rpc_tax_inclusive.sql");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_booking_with_locking/);
    expect(sql).toMatch(/COALESCE\(\(p_booking_data->>'tax_inclusive'\)::BOOLEAN, true\)/);
    expect(sql).toMatch(/provider_vat_number_snapshot/);
    expect(sql).toMatch(/platform_fee_amount/);
    expect(sql).toMatch(/loyalty_discount_amount/);
    expect(sql).toMatch(/SET search_path = public, extensions, pg_temp/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.create_booking_with_locking/);
    expect(sql).toMatch(/FROM PUBLIC, anon/);
  });

  it("10305 puts only a rounding penny on provider earnings (F2-06)", () => {
    const sql = readMigration("10305_refund_component_penny_cap.sql");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_finance_ledger_from_booking_refund/);
    expect(sql).toMatch(/IF abs\(v_adj\) <= 0\.05 THEN/);
    expect(sql).toMatch(/v_r_pe := v_r_pe \+ v_adj/);
    expect(sql).toMatch(/component gap % left off provider_earnings/);
    expect(sql).not.toMatch(/v_adj := v_target - v_sum_parts;\s*v_r_pe := v_r_pe \+ v_adj;/);
    expect(sql).toMatch(/transaction_type = 'service_fee'/);
    expect(sql).toMatch(/'service_fee', 'refund'/);
    expect(sql).toMatch(/IF v_pf < 0 THEN/);
    expect(sql).toMatch(/v_sf := v_sf \+ v_pf/);
  });

  it("10141 allow-lists finance_audit_run named queries (F2-32)", () => {
    const sql = readMigration("10141_finance_audit_run_allowlist.sql");
    expect(sql).toMatch(/query is not on the allow-list/);
    expect(sql).toMatch(/duplicate_source_payment_rows/);
    expect(sql).toMatch(/completed_refunds_without_ledger/);
    expect(sql).toMatch(/paid_product_orders_missing_ledger/);
    expect(sql).toMatch(/handle_new_user_search_path/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.finance_audit_run\(TEXT\) FROM PUBLIC, anon, authenticated/);
    expect(sql).not.toMatch(/EXECUTE USING/);
  });

  it("10335 repairs stranded ledgers and recognizes subscription terms from payment metadata", () => {
    const sql = readMigration("10335_finance_accuracy_repairs.sql");
    expect(sql).toMatch(/ft\.metadata->>'term_start'/);
    expect(sql).toMatch(/ft\.metadata->>'term_end'/);
    expect(sql).toMatch(/recognition_basis', 'term_elapsed'/);
    expect(sql).toMatch(/additional_charge_payment/);
    expect(sql).toMatch(/list_online_booking_payments_missing_ledger\(\s*p_provider,\s*p_before,\s*p_limit,\s*NULL::uuid\s*\)/);
    expect(sql).toMatch(/repair_stranded_online_booking_ledgers/);
    expect(sql).toMatch(/repair_cash_residual_earnings_shortfall/);
    expect(sql).toMatch(/catch_up_period_revenue_recognition/);
    expect(sql).toMatch(/finance_remove_refund_ledger/);
    expect(sql).toMatch(/commission_percentage_snapshot/);
    expect(sql).toMatch(/is_active IS TRUE/);
    expect(sql).toMatch(/posted_earnings <= 0/);
    expect(sql).toMatch(/walk_in_additional_charge/);
    expect(sql).toMatch(/l\.tenant_id = v_tenant_id OR l\.tenant_id IS NULL/);
    expect(sql).toMatch(/IF v_fees > v_gross THEN/);
    expect(sql).toMatch(/v_fees - v_gross/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\._shadow_replay_finance_tx_row/);
    expect(sql).toMatch(/ux_finance_transactions_source_payment_per_type/);
    expect(sql).toMatch(/residual_added/);
  });

  it("1017 widens service fee validation and no-ops cancellation snapshot when policy missing", () => {
    const sql = readMigration("1017_booking_fee_validation_and_policy_snapshot.sql");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION validate_service_fee_calculation/i);
    expect(sql).toMatch(/loyalty_discount_amount/);
    expect(sql).toMatch(/travel_fee/);
    expect(sql).toMatch(/base_after_discounts/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.set_booking_cancellation_policy_snapshot/i);
    expect(sql).toMatch(/IF NOT FOUND THEN\s*\n\s*RETURN NEW;/);
    expect(sql).not.toMatch(/COALESCE\(v_policy\.id/);
  });
});
