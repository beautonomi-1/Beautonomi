import { roundCurrency } from "@beautonomi/utils";
import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAuthInApi, successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

function isNotExpired(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return true;
  const ts = new Date(expiresAt).getTime();
  if (!Number.isFinite(ts)) return true;
  return ts >= Date.now();
}

/**
 * GET /api/me/membership
 *
 * Returns the current user's active memberships:
 * - membership: platform membership (customer_memberships + memberships) if any
 * - provider_memberships: active salon/provider plans (user_memberships + membership_plans)
 */
export async function GET(request: NextRequest) {
  try {
    // Any signed-in user may read their own memberships. A role allow-list
    // 403'd admin / onboarding / support accounts mid-booking (checkout preview).
    const { user } = await requireAuthInApi(request);
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // 1) Platform membership (customer_memberships + memberships)
    const { data: activeRows, error: cmError } = await admin
      .from("customer_memberships")
      .select(
        `
        id,
        status,
        started_at,
        expires_at,
        auto_renew,
        membership:memberships(id, name, description, price, currency, billing_period)
      `
      )
      .eq("customer_id", user.id)
      .eq("status", "active")
      .order("expires_at", { ascending: false });

    let hasPlatformMembership = false;
    let membership: {
      id: string;
      name: string;
      description?: string;
      billing_cycle: string;
      expires_at: string | null;
      auto_renew: boolean;
    } | null = null;
    let benefits: { name: string; description?: string }[] = [];

    if (cmError) {
      throw new Error(cmError.message || "Failed to read memberships");
    }
    if (activeRows && activeRows.length > 0) {
      const validRows = (activeRows as any[]).filter((row) => isNotExpired(row?.expires_at ?? null));
      const first = validRows[0] as any;
      const plan = first?.membership;
      if (first && plan) {
        hasPlatformMembership = true;
        try {
          const { data: benefitRows } = await admin
            .from("membership_benefits")
            .select("benefit_name, benefit_description")
            .eq("membership_id", plan.id)
            .eq("is_active", true)
            .order("display_order");
          benefits = (benefitRows || []).map((b: any) => ({
            name: b.benefit_name,
            description: b.benefit_description ?? undefined,
          }));
        } catch {
          // ignore
        }
        membership = {
          id: first.id,
          name: plan.name,
          description: plan.description ?? undefined,
          billing_cycle: plan.billing_period === "yearly" ? "yearly" : "monthly",
          expires_at: first.expires_at ?? null,
          auto_renew: first.auto_renew !== false,
        };
      }
      const staleIds = (activeRows as any[])
        .filter((row) => row?.id && !isNotExpired(row?.expires_at ?? null))
        .map((row) => row.id as string);
      if (staleIds.length > 0) {
        await admin
          .from("customer_memberships")
          .update({
            status: "expired",
            auto_renew: false,
            updated_at: new Date().toISOString(),
          })
          .in("id", staleIds);
      }
    }

    // 2) Salon/provider memberships (user_memberships + membership_plans + providers)
    //    Include active AND past_due (past_due with grace still confers benefits).
    const { data: umRows, error: umError } = await (admin
      .from("user_memberships") as any)
      .select(
        `
        id,
        provider_id,
        plan_id,
        status,
        started_at,
        expires_at,
        auto_renew,
        payment_method_id,
        next_billing_at,
        last_payment_at,
        renewal_failure_count,
        past_due_since,
        paused_until,
        scheduled_plan_id,
        scheduled_change_at,
        metadata,
        plan:membership_plans!user_memberships_plan_id_fkey(id, name, description, price_monthly, currency, discount_percent, is_active),
        provider:providers(id, business_name, slug, tenant_id)
      `
      )
      .eq("user_id", user.id)
      .in("status", ["active", "past_due", "paused"])
      .order("expires_at", { ascending: false, nullsFirst: false });

    const provider_memberships: {
      id: string;
      provider_id: string;
      provider_name: string;
      provider_slug: string | null;
      plan_id: string;
      plan_name: string;
      plan_description: string | null;
      discount_percent: number;
      plan_is_active: boolean;
      price_monthly: number;
      currency: string;
      status: string;
      expires_at: string | null;
      started_at: string;
      auto_renew: boolean;
      next_billing_at: string | null;
      last_payment_at: string | null;
      past_due_since: string | null;
      paused: boolean;
      paused_until: string | null;
      scheduled_plan_id: string | null;
      scheduled_plan_name: string | null;
      scheduled_change_at: string | null;
      renewal_payment_method_missing?: boolean;
      card: { last4: string; brand: string; exp: string } | null;
    }[] = [];

    if (umError) {
      throw new Error(umError.message || "Failed to read salon memberships");
    }

    // Collect payment_method_ids to fetch card info in one go.
    const pmIdSet = new Set<string>();
    if (umRows && Array.isArray(umRows)) {
      for (const row of umRows as any[]) {
        if (row.payment_method_id) pmIdSet.add(row.payment_method_id);
      }
    }

    const cardMap = new Map<string, { last4: string; brand: string; exp: string }>();
    if (pmIdSet.size > 0) {
      const { data: pmRows } = await (supabase.from("payment_methods") as any)
        .select("id, last_four, card_brand, expiry_month, expiry_year")
        .in("id", [...pmIdSet])
        .eq("is_active", true);
      for (const pm of (pmRows ?? []) as any[]) {
        cardMap.set(pm.id, {
          last4: pm.last_four ?? "••••",
          brand: pm.card_brand ?? "card",
          exp: `${String(pm.expiry_month ?? "").padStart(2, "0")}/${pm.expiry_year ?? ""}`,
        });
      }
    }

    if (umRows && Array.isArray(umRows)) {
      // Expire an ended active term only when the renewal cron will not charge it.
      // A saved card with a next billing date stays active so the cron can renew it.
      // `past_due` rows stay with the cron, which owns the grace window.
      const staleUserMembershipIds: string[] = [];
      for (const row of umRows as any[]) {
        const plan = row.plan;
        const provider = row.provider;
        const rowStatus: string = row?.status ?? "active";

        const termEnded = rowStatus === "active" && !isNotExpired(row?.expires_at ?? null);
        const renewalWillRun =
          row?.auto_renew === true &&
          Boolean(row?.payment_method_id) &&
          Boolean(row?.next_billing_at);
        if (termEnded && row?.id) {
          if (!renewalWillRun) staleUserMembershipIds.push(row.id);
          continue;
        }

        // Include all of the customer's active/past_due salon memberships. Do not gate on
        // request tenant_id — tenant resolution (headers/subdomain) can differ from
        // the provider row's tenant and would incorrectly hide valid subscriptions.
        if (plan && provider) {
          provider_memberships.push({
            id: row.id,
            provider_id: row.provider_id,
            provider_name: (provider.business_name || "Provider").trim(),
            provider_slug: provider.slug ?? null,
            plan_id: row.plan_id,
            plan_name: (plan.name || "Plan").trim(),
            plan_description: plan.description ?? null,
            discount_percent: Number(plan.discount_percent ?? 0),
            plan_is_active: plan.is_active !== false,
            price_monthly: Number(plan.price_monthly ?? 0),
            currency: plan.currency || lastResortCurrency,
            status: rowStatus,
            expires_at: row.expires_at ?? null,
            started_at: row.started_at || new Date().toISOString(),
            auto_renew: row.auto_renew === true,
            next_billing_at: row.next_billing_at ?? null,
            last_payment_at: row.last_payment_at ?? null,
            past_due_since: row.past_due_since ?? null,
            paused: rowStatus === "paused",
            paused_until: row.paused_until ?? null,
            scheduled_plan_id: row.scheduled_plan_id ?? null,
            scheduled_plan_name: null,
            scheduled_change_at: row.scheduled_change_at ?? null,
            renewal_payment_method_missing:
              (row.metadata as { renewal_payment_method_missing?: boolean } | null)
                ?.renewal_payment_method_missing === true,
            card: row.payment_method_id ? (cardMap.get(row.payment_method_id) ?? null) : null,
          });
        }
      }
      if (staleUserMembershipIds.length > 0) {
        await (admin.from("user_memberships") as any)
          .update({
            status: "expired",
            auto_renew: false,
            next_billing_at: null,
            updated_at: new Date().toISOString(),
          })
          .in("id", staleUserMembershipIds);
      }

      const scheduledIds = [
        ...new Set(
          provider_memberships
            .map((m) => m.scheduled_plan_id)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        ),
      ];
      if (scheduledIds.length > 0) {
        const { data: scheduledPlans } = await admin
          .from("membership_plans")
          .select("id, name")
          .in("id", scheduledIds);
        const nameById = new Map(
          ((scheduledPlans ?? []) as Array<{ id: string; name?: string | null }>).map((p) => [
            p.id,
            (p.name || "Plan").trim(),
          ]),
        );
        for (const membership of provider_memberships) {
          if (membership.scheduled_plan_id) {
            membership.scheduled_plan_name = nameById.get(membership.scheduled_plan_id) ?? null;
          }
        }
      }
    }

    // 3) Savings from membership discounts applied on bookings
    let savingsThisMonth = 0;
    let savingsLifetime = 0;
    let savingsCurrency = lastResortCurrency;
    try {
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);
      const { data: discountRows } = await supabase
        .from("bookings")
        .select("membership_discount_amount, currency, created_at")
        .eq("customer_id", user.id)
        .gt("membership_discount_amount", 0);

      for (const row of (discountRows ?? []) as Array<{
        membership_discount_amount?: number | string | null;
        currency?: string | null;
        created_at?: string | null;
      }>) {
        const amt = Number(row.membership_discount_amount ?? 0);
        if (!Number.isFinite(amt) || amt <= 0) continue;
        savingsLifetime += amt;
        if (row.created_at && new Date(row.created_at) >= monthStart) {
          savingsThisMonth += amt;
        }
        if (row.currency && typeof row.currency === "string") {
          savingsCurrency = row.currency;
        }
      }
      savingsThisMonth = roundCurrency(savingsThisMonth);
      savingsLifetime = roundCurrency(savingsLifetime);
    } catch {
      // non-fatal — savings stay at 0
    }

    return successResponse({
      has_membership: hasPlatformMembership,
      membership,
      benefits,
      savings: { this_month: savingsThisMonth, lifetime: savingsLifetime },
      savings_currency: savingsCurrency,
      provider_memberships,
    });
  } catch (error) {
    return handleApiError(error, "Failed to fetch membership");
  }
}
