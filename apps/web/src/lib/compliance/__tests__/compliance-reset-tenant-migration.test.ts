import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrationsDir = join(process.cwd(), "..", "..", "supabase", "migrations");

function readMigration(name: string): string {
  return readFileSync(join(migrationsDir, name), "utf8");
}

describe("1021 compliance reset tenant migration (static contract)", () => {
  const sql = readMigration("1021_compliance_reset_tenant_complete.sql");

  it("unlinks user_referrals.booking_id before bookings delete", () => {
    expect(sql).toMatch(/UPDATE public\.user_referrals\s+SET booking_id = NULL/i);
    expect(sql).toMatch(/"t": "bookings"/);
  });

  it("deletes payments, payment_disputes, and payment_transactions", () => {
    expect(sql).toMatch(/"t": "payments"/);
    expect(sql).toMatch(/"t": "payment_disputes"/);
    expect(sql).toMatch(/"t": "payment_transactions"/);
    expect(sql).toMatch(/"t": "booking_payments"/);
  });

  it("preserves support_mailboxes and brand_settings", () => {
    expect(sql).not.toMatch(/DELETE FROM public\.support_mailboxes/i);
    expect(sql).not.toMatch(/DELETE FROM public\.brand_settings/i);
  });

  it("disables append-only brand triggers when present", () => {
    expect(sql).toMatch(/DISABLE TRIGGER brand_brief_versions_no_update/i);
    expect(sql).toMatch(/DISABLE TRIGGER brand_asset_versions_no_update/i);
    expect(sql).toMatch(/pg_trigger/);
  });

  it("counts completed bookings only for provider total_bookings recompute", () => {
    expect(sql).toMatch(/total_bookings = COALESCE\(\(SELECT COUNT\(\*\) FROM public\.bookings b WHERE b\.provider_id = p\.id AND b\.status = 'completed'\)/);
  });

  it("deletes explore_sounds only when no explore_posts reference remains", () => {
    expect(sql).toMatch(/"t": "explore_sounds"/);
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM public\.explore_posts ep WHERE ep\.sound_id = explore_sounds\.id\)/);
  });

  it("scopes notification and queue rows on order_id and conversation_id", () => {
    expect(sql).toMatch(/->>'order_id'/);
    expect(sql).toMatch(/->>'conversation_id'/);
    expect(sql).toMatch(/payload #>> '\{data,order_id\}'/);
    expect(sql).toMatch(/payload #>> '\{data,product_order_id\}'/);
    expect(sql).toMatch(/payload #>> '\{data,conversation_id\}'/);
    expect(sql).toMatch(/payload #>> '\{_queue_meta,tenant_id\}'/);
  });

  it("merges brand_reset_tenant_data on live runs", () => {
    expect(sql).toMatch(/v_brand := public\.brand_reset_tenant_data\(p_tenant_id\)/);
  });

  it("deletes extended transactional tables", () => {
    expect(sql).toMatch(/"t": "cart_items"/);
    expect(sql).toMatch(/"t": "provider_location_events"/);
    expect(sql).toMatch(/"t": "travel_routes"/);
    expect(sql).toMatch(/"t": "ads_budget_orders"/);
    expect(sql).toMatch(/"t": "content_reports"/);
  });

  it("does not swallow delete errors with EXCEPTION WHEN OTHERS in the main plan loop", () => {
    expect(sql).not.toMatch(/skipped', 'error'/);
    expect(sql).not.toMatch(/EXCEPTION WHEN OTHERS THEN/);
  });

  it("covers plan transactional extras (whatsapp, wallet refunds, stock reversal)", () => {
    expect(sql).toMatch(/"t": "whatsapp_customer_messages"/);
    expect(sql).toMatch(/"t": "wallet_bank_refund_requests"/);
    expect(sql).toMatch(/"t": "provider_pay_runs"/);
    expect(sql).toMatch(/_stock_movements_reversed/);
    expect(sql).toMatch(/COALESCE\(n\.metadata, '\{\}'::jsonb\)/);
  });
});

type PlanEntry = { t: string; where: string; via: string };
const PLAN_RE = /v_plan JSONB := '(\[[\s\S]*?\n  \])'::jsonb;/;

function resetFunction(sql: string): string {
  const match = sql
    .replace(/\r\n/g, "\n")
    .match(
      /CREATE OR REPLACE FUNCTION public\.compliance_reset_tenant_transactions\([\s\S]*?\n\$\$;/,
    );
  if (!match) throw new Error("reset function not found");
  return match[0];
}

function planOf(sql: string): PlanEntry[] {
  const match = resetFunction(sql).match(PLAN_RE);
  if (!match) throw new Error("v_plan not found");
  return JSON.parse(match[1].replace(/''/g, "'")) as PlanEntry[];
}

describe("10336 tenant reset coverage", () => {
  const before = readMigration("1021_compliance_reset_tenant_complete.sql");
  const after = readMigration("10336_compliance_reset_tenant_coverage.sql");
  const plan = planOf(after);
  const index = (t: string) => plan.findIndex((e) => e.t === t);
  const where = (t: string) => plan.find((e) => e.t === t)?.where ?? "";
  const changed = ["payment_transactions", "journal_entries"];

  it("keeps every unchanged 1021 entry, in the same order", () => {
    const old = planOf(before).filter((e) => !changed.includes(e.t));
    const names = new Set(old.map((e) => e.t));
    expect(plan.filter((e) => names.has(e.t))).toEqual(old);
  });

  it("changes nothing outside the plan and the marked control block", () => {
    const normalize = (sql: string, stripProviderLastBookingUnlink = false) => {
      let body = resetFunction(sql)
        .replace(PLAN_RE, "PLAN")
        .replace(/  -- 10336:begin[\s\S]*?  -- 10336:end\r?\n/, "")
        .replace(/\u2014/g, "-")
        .replace(/─/g, "-")
        .replace(/\uFFFD/g, "-")
        .replace(/\?\?/g, "--");
      if (stripProviderLastBookingUnlink) {
        body = body.replace(
          /    IF v_t = 'bookings' AND to_regclass\('public\.provider_clients'\) IS NOT NULL THEN[\s\S]*?provider_clients_last_booking_unlink[\s\S]*?    END IF;\r?\n/,
          "",
        );
      }
      return body.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n");
    };
    expect(normalize(after, true)).toBe(normalize(before));
  });

  it("unlinks provider_clients.last_booking_id before bookings delete", () => {
    expect(after).toMatch(
      /UPDATE public\.provider_clients\s+SET last_booking_id = NULL/i,
    );
    expect(after).toMatch(/provider_clients_last_booking_unlink/);
  });

  it("lists each table once and scopes every entry to the tenant", () => {
    expect(new Set(plan.map((e) => e.t)).size).toBe(plan.length);
    for (const entry of plan) expect(entry.where).toContain("$1");
  });

  it("clears tenant locks before the loop and never platform locks", () => {
    const lock = after.indexOf("DELETE FROM public.financial_period_locks WHERE tenant_id = $1");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(after.indexOf("-- Main plan:"));
    expect(after).not.toMatch(/DELETE FROM public\.financial_period_locks WHERE tenant_id IS NULL/);
  });

  it("deletes children before the parents their filters rely on", () => {
    const pairs = [
      ["payment_transactions", "additional_charges"],
      ["payment_transactions", "product_orders"],
      ["payment_transactions", "custom_requests"],
      ["journal_entries", "bookings"],
      ["audit_deleted_booking_services", "bookings"],
      ["marketing_campaign_sends", "marketing_campaigns"],
      ["search_event_actions", "search_events"],
      ["terminal_upsell_lead_activities", "terminal_upsell_leads"],
    ];
    for (const [child, parent] of pairs) {
      expect(index(child)).toBeGreaterThan(-1);
      expect(index(child)).toBeLessThan(index(parent));
    }
  });

  it("keeps refunds owed, active holds and open fraud cases", () => {
    expect(where("stale_payment_refunds")).toContain("refund_status = 'completed'");
    expect(where("provider_payout_holds")).toContain("released_at IS NOT NULL");
    expect(where("fraud_cases")).toContain("status IN ('released', 'closed')");
    expect(where("online_payment_checkouts")).toContain("s.refund_status <> 'completed'");
  });

  it("does not delete preserved tables", () => {
    for (const t of [
      "webhook_events",
      "identity_verification_sessions",
      "apple_iap_transactions",
      "ai_usage_log",
      "document_sequences",
      "whatsapp_delivery_log",
      "providers",
      "users",
    ]) {
      expect(index(t)).toBe(-1);
    }
  });
});
