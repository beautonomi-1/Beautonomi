import { addMoney } from "@beautonomi/utils";
import { productOrderKeptAmount } from "@/lib/orders/product-order-tender";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAdminSection, successResponse, notFoundResponse, handleApiError  } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_USERS_TRUST } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { getUserRowIfAccessibleToAdminTenant } from "@/lib/tenant/admin-user-tenant-access";
import { z } from "zod";
import { writeAuditLog, extractRequestMeta } from "@/lib/audit/audit";
import { syncUserAuthMetadataToPublicProfile } from "@/lib/auth/sync-user-auth-metadata";
import { fetchFinanceLedgerRowsForTenant } from "@/lib/admin/finance-ledger-tenant";
import { getAvailablePayoutBalance } from "@/lib/provider/available-payout-balance";
import { resolveAgeBand, ageBandForLocks, readSafetySettingsStored, effectiveSafetySettings } from "@/lib/age-assurance";
import { resolveUsersByWhatsAppPhone } from "@/lib/whatsapp/resolve-users-by-phone";
import {
  medianDaysBetweenVisits,
  daysSince,
  type CompletedBookingLite,
} from "@/lib/admin/marketplace-health";
import {
  fetchFinanceLedgerExportRowsForTenant,
  financeExportRowsAsLedgerRows,
} from "@/lib/admin/finance-ledger-tenant";
import { sumPlatformContributionForBookings } from "@/lib/admin/marketplace-health-contribution";

function sanitizeUserForAdmin(row: Record<string, unknown>) {
  const { two_factor_secret: _tfs, ...rest } = row;
  return rest;
}

/**
 * GET /api/admin/users/[id]
 * 
 * Get detailed user information
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAdminSection(ADMIN_SECTION_USERS_TRUST, request);

    const { id } = await params;
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const tenantId = await resolveAdminApiTenantId(request);

    const userData = await getUserRowIfAccessibleToAdminTenant(admin, tenantId, id);
    if (!userData) {
      return notFoundResponse("User not found");
    }

    type UserRow = { role?: string };
    const stats: Record<string, unknown> = {};
    const userRow = userData as UserRow;
    let recent_product_orders: unknown[] = [];

    const { data: addresses } = await admin
      .from("user_addresses")
      .select("*")
      .eq("user_id", id)
      .order("is_default", { ascending: false })
      .order("created_at", { ascending: false });

    const { data: payment_methods } = await admin
      .from("payment_methods")
      .select(
        "id, type, provider, last_four, expiry_month, expiry_year, card_brand, is_default, is_active, created_at",
      )
      .eq("user_id", id)
      .order("is_default", { ascending: false });

    const { data: wallet } = await admin
      .from("user_wallets")
      .select("balance, currency, updated_at")
      .eq("user_id", id)
      .maybeSingle();

    const { data: bankAccountRows } = await admin
      .from("customer_bank_accounts")
      .select(
        "id, bank_name, bank_code, account_name, account_number_last4, verified, name_match, is_primary, deleted_at",
      )
      .eq("user_id", id)
      .is("deleted_at", null)
      .order("is_primary", { ascending: false });

    const bank_accounts = (bankAccountRows ?? []).map((row) => ({
      id: row.id,
      bank_name: row.bank_name ?? row.bank_code ?? null,
      account_name: row.account_name ?? null,
      account_number_last4: row.account_number_last4 ?? null,
      verified: Boolean(row.verified),
      name_match: row.name_match ?? null,
      is_primary: Boolean(row.is_primary),
    }));

    const { data: openBankRefund } = await admin
      .from("wallet_bank_refund_requests")
      .select("id, request_number, status, amount, net_amount, currency")
      .eq("user_id", id)
      .in("status", ["pending", "approved"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (userRow.role === "customer") {
      const { count: bookingCount } = await supabase
        .from("bookings")
        .select("*", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .eq("customer_id", id);

      const { data: bookings } = await supabase
        .from("bookings")
        .select("total_amount")
        .eq("tenant_id", tenantId)
        .eq("customer_id", id)
        .in("status", ["completed", "confirmed"]);

      const totalSpent = bookings?.reduce((sum, b) => addMoney(sum, b.total_amount || 0), 0) || 0;

      const { data: lastBooking } = await supabase
        .from("bookings")
        .select("scheduled_at")
        .eq("tenant_id", tenantId)
        .eq("customer_id", id)
        .order("scheduled_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      stats.total_bookings = bookingCount || 0;
      stats.total_spent = totalSpent;
      stats.last_booking_date = lastBooking?.scheduled_at || null;

      const { count: productOrderCount } = await admin
        .from("product_orders")
        .select("id, provider:providers!inner(tenant_id)", { count: "exact", head: true })
        .eq("customer_id", id)
        .eq("provider.tenant_id", tenantId);

      const { data: productOrdersForSpend } = await admin
        .from("product_orders")
        .select("total_amount, refunded_amount, payment_status, provider:providers!inner(tenant_id)")
        .eq("customer_id", id)
        .eq("provider.tenant_id", tenantId);

      const poRows = (productOrdersForSpend ?? []) as {
        total_amount?: number;
        refunded_amount?: number | null;
        payment_status?: string;
      }[];
      const product_orders_paid_total = poRows
        .filter((o) => {
          const payment = String(o.payment_status ?? "");
          return payment === "paid" || payment === "partially_refunded" || payment === "refunded";
        })
        .reduce((s, o) => addMoney(s, productOrderKeptAmount(o)), 0);

      stats.product_orders_count = productOrderCount ?? 0;
      stats.product_orders_paid_total = product_orders_paid_total;

      const { data: completedRows } = await supabase
        .from("bookings")
        .select("id, scheduled_at, customer_id, provider_id")
        .eq("tenant_id", tenantId)
        .eq("customer_id", id)
        .eq("status", "completed");
      const completedLite = (completedRows ?? []).map((b) => ({
        id: String(b.id),
        scheduled_at: String(b.scheduled_at),
        customer_id: id,
        provider_id: String(b.provider_id),
      }));
      stats.completed_visits_lifetime = completedLite.length;
      const w30 = new Date();
      w30.setUTCDate(w30.getUTCDate() - 30);
      stats.completed_visits_30d = completedLite.filter(
        (b) => new Date(b.scheduled_at) >= w30,
      ).length;
      const lastCompleted = completedLite.reduce<string | null>((best, b) => {
        if (!best || new Date(b.scheduled_at) > new Date(best)) return b.scheduled_at;
        return best;
      }, null);
      stats.last_completed_at = lastCompleted;
      stats.days_since_last_completed = daysSince(lastCompleted);
      stats.is_repeat_customer = completedLite.length >= 2;
      stats.median_days_between_completed_visits = medianDaysBetweenVisits(
        completedLite as CompletedBookingLite[],
      );

      const bookingIds = new Set(completedLite.map((b) => b.id));
      const ledger = await fetchFinanceLedgerExportRowsForTenant(
        admin,
        tenantId,
        { start: "1970-01-01T00:00:00.000Z", end: new Date().toISOString() },
        {},
      );
      stats.contribution_to_date = sumPlatformContributionForBookings(
        financeExportRowsAsLedgerRows(ledger),
        bookingIds,
      );

      const { data: recentPo } = await admin
        .from("product_orders")
        .select(
          "id, order_number, status, payment_status, total_amount, refunded_amount, currency, fulfillment_type, created_at, provider:providers!inner(id, business_name, tenant_id)",
        )
        .eq("customer_id", id)
        .eq("provider.tenant_id", tenantId)
        .order("created_at", { ascending: false })
        .limit(25);
      recent_product_orders = recentPo ?? [];
    } else if (userRow.role === "provider_owner") {
      const { data: ownedProviders, count: providerCount } = await admin
        .from("providers")
        .select("id, business_name", { count: "exact" })
        .eq("user_id", id)
        .eq("tenant_id", tenantId);

      stats.provider_count = providerCount || 0;

      // Build a compact finance summary for the primary owned provider.
      let provider_finance_summary: Record<string, unknown> | null = null;
      const primaryProvider = (ownedProviders ?? [])[0] as { id: string; business_name?: string } | undefined;
      if (primaryProvider?.id) {
        try {
          const now = new Date();
          const allTime = "1970-01-01T00:00:00.000Z";
          const ledger = await fetchFinanceLedgerRowsForTenant(
            admin,
            tenantId,
            { start: allTime, end: now.toISOString() },
            { restrictProviderIds: [primaryProvider.id] },
          );
          let gross = 0;
          let fees = 0;
          let commission = 0;
          let net = 0;
          let refunds = 0;
          let completedPayouts = 0;
          for (const row of ledger) {
            const type = String(row.transaction_type ?? "");
            const amount = Number(row.amount ?? 0);
            const rowNet = Number(row.net ?? row.amount ?? 0);
            if (type === "payment" || type === "provider_earnings" || type === "tip" || type === "travel_fee" || type === "cancellation_fee") {
              gross = addMoney(gross, amount);
              fees = addMoney(fees, Number(row.fees ?? 0));
              commission = addMoney(commission, Number(row.commission ?? 0));
              net = addMoney(net, rowNet);
            } else if (type === "refund") {
              refunds = addMoney(refunds, Math.abs(rowNet));
            } else if (type === "payout") {
              completedPayouts = addMoney(completedPayouts, Math.abs(rowNet));
            }
          }
          const payoutData = await getAvailablePayoutBalance(admin, primaryProvider.id, { tenantId });
          provider_finance_summary = {
            provider_id: primaryProvider.id,
            provider_name: primaryProvider.business_name ?? null,
            gross,
            fees,
            commission,
            net,
            refunds,
            completed_payouts: completedPayouts,
            available_payout: payoutData.availableBalance,
            pending_payouts: payoutData.pendingPayoutsSum,
          };
        } catch (finErr) {
          console.warn("[admin/users/:id] provider finance summary failed:", finErr);
        }
      }

      Object.assign(stats, { provider_finance_summary });
    }

    const { data: supportTicketsRaw } = await admin
      .from("support_tickets")
      .select(
        "id, ticket_number, subject, status, priority, category, provider_id, created_at, provider:providers(tenant_id)",
      )
      .eq("user_id", id)
      .order("created_at", { ascending: false })
      .limit(40);

    const support_tickets = (supportTicketsRaw ?? []).filter((t: Record<string, unknown>) => {
      if (!t.provider_id) return true;
      const prov = t.provider;
      const p = (Array.isArray(prov) ? prov[0] : prov) as { tenant_id?: string } | undefined;
      return p?.tenant_id === tenantId;
    });

    let last_sign_in_at: string | null = null;
    let email_verified = Boolean((userData as { email_verified?: boolean }).email_verified);
    let phone_verified = Boolean((userData as { phone_verified?: boolean }).phone_verified);
    let auth_phone: string | null = null;
    try {
      const { data: authRow } = await admin.auth.admin.getUserById(id);
      const authUser = authRow?.user;
      if (authUser) {
        last_sign_in_at = authUser.last_sign_in_at ?? null;
        email_verified = email_verified || Boolean(authUser.email_confirmed_at);
        phone_verified = phone_verified || Boolean(authUser.phone_confirmed_at);
        // Capture phone from auth — for OTP/phone-login users it may only exist here.
        auth_phone =
          (authUser as unknown as { phone?: string }).phone ||
          (authUser.user_metadata as { phone?: string } | undefined)?.phone ||
          null;
        await syncUserAuthMetadataToPublicProfile(admin, id, authUser);
      }
    } catch (authErr) {
      console.warn("[admin/users/:id] auth metadata lookup failed:", authErr);
    }

    // Resolved phone: prefer public.users column (authoritative after verification),
    // fall back to auth.users phone for OTP-signup users who haven't synced yet.
    const resolved_phone =
      (userData as { phone?: string | null }).phone || auth_phone || null;

    let shared_phone_account_count = 0;
    if (resolved_phone) {
      const { users: phoneUsers } = await resolveUsersByWhatsAppPhone(admin, resolved_phone);
      shared_phone_account_count = phoneUsers.length;
    }

    const last_login_at =
      typeof (userData as { last_login_at?: string | null }).last_login_at === "string"
        ? (userData as { last_login_at?: string | null }).last_login_at
        : null;
    const last_active_at =
      [last_sign_in_at, last_login_at]
        .filter(Boolean)
        .sort((a, b) => Date.parse(String(b)) - Date.parse(String(a)))[0] ?? null;

    const [
      ageBand,
      safetyStored,
      blocksAsBlocker,
      blocksAsBlocked,
      userReportsAgainst,
    ] = await Promise.all([
      resolveAgeBand(id, admin),
      readSafetySettingsStored(id, admin),
      admin
        .from("user_blocks")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .eq("blocker_id", id),
      admin
        .from("user_blocks")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .eq("blocked_user_id", id),
      admin
        .from("user_reports")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .eq("reported_user_id", id)
        .neq("status", "dismissed"),
    ]);

    const safetyEffective = await effectiveSafetySettings(ageBandForLocks(ageBand), safetyStored, tenantId);
    const safetySettings: Record<string, boolean> = {};
    const safetyLocked: Record<string, boolean> = {};
    for (const key of [
      "restricted_mode",
      "hide_social_feed",
      "disable_comments_likes",
      "disable_direct_messaging",
      "sensitive_content_filter",
      "require_device_auth",
    ] as const) {
      safetySettings[key] = safetyEffective[key].value;
      safetyLocked[key] = safetyEffective[key].locked;
    }

    const safetyTicketsCount = (support_tickets as unknown[]).filter((t) => {
      const row = t as { category?: string };
      return row.category === "safety_emergency" || row.category === "safety_report_user";
    }).length;

    const { data: profileRow } = await admin
      .from("user_profiles")
      .select("privacy_settings")
      .eq("user_id", id)
      .maybeSingle();

    const privacySettings =
      profileRow?.privacy_settings && typeof profileRow.privacy_settings === "object"
        ? (profileRow.privacy_settings as Record<string, unknown>)
        : {};

    const legal_acceptance = {
      partner_eula_version:
        typeof privacySettings.partner_eula_version === "string"
          ? privacySettings.partner_eula_version
          : null,
      partner_eula_accepted_at:
        typeof privacySettings.partner_eula_accepted_at === "string"
          ? privacySettings.partner_eula_accepted_at
          : null,
      customer_eula_version:
        typeof privacySettings.customer_eula_version === "string"
          ? privacySettings.customer_eula_version
          : null,
      customer_eula_accepted_at:
        typeof privacySettings.customer_eula_accepted_at === "string"
          ? privacySettings.customer_eula_accepted_at
          : null,
    };

    return successResponse({
      ...sanitizeUserForAdmin(userData as Record<string, unknown>),
      // Resolved phone: public.users first, then auth.users fallback.
      phone: resolved_phone,
      last_sign_in_at,
      last_active_at,
      verification: {
        email_verified,
        phone_verified,
        identity_verified: Boolean((userData as { identity_verified?: boolean }).identity_verified),
        identity_verification_status:
          typeof (userData as { identity_verification_status?: string }).identity_verification_status ===
          "string"
            ? (userData as { identity_verification_status?: string }).identity_verification_status
            : null,
      },
      whatsapp: {
        opted_out_at:
          typeof (userData as { whatsapp_opted_out_at?: string | null }).whatsapp_opted_out_at ===
          "string"
            ? (userData as { whatsapp_opted_out_at?: string }).whatsapp_opted_out_at
            : null,
        opt_in_at:
          typeof (userData as { whatsapp_opt_in_at?: string | null }).whatsapp_opt_in_at === "string"
            ? (userData as { whatsapp_opt_in_at?: string }).whatsapp_opt_in_at
            : null,
        notifications_enabled: Boolean(
          (userData as { whatsapp_notifications_enabled?: boolean }).whatsapp_notifications_enabled,
        ),
        shared_phone_account_count,
      },
      stats,
      addresses: addresses ?? [],
      payment_methods: payment_methods ?? [],
      wallet: wallet ?? null,
      bank_accounts,
      open_bank_refund: openBankRefund ?? null,
      support_tickets,
      recent_product_orders,
      trust_safety: {
        age_band: ageBand.band,
        age_source: ageBand.source,
        safety_settings: safetySettings,
        safety_locked: safetyLocked,
        blocks_initiated_count: blocksAsBlocker.count ?? 0,
        blocks_received_count: blocksAsBlocked.count ?? 0,
        user_reports_count: userReportsAgainst.count ?? 0,
        safety_support_tickets_count: safetyTicketsCount,
      },
      legal_acceptance,
    });
  } catch (error) {
    return handleApiError(error, "Failed to fetch user");
  }
}

/**
 * PATCH /api/admin/users/[id]
 * 
 * Update user (suspend/reactivate)
 */
const updateUserSchema = z.object({
  full_name: z.string().min(1).max(200).optional(),
  phone: z.string().max(30).nullable().optional(),
  avatar_url: z.string().url().nullable().optional(),
  deactivated_at: z.string().nullable().optional(),
  deactivation_reason: z.string().nullable().optional(),
  email_notifications_enabled: z.boolean().optional(),
  sms_notifications_enabled: z.boolean().optional(),
  push_notifications_enabled: z.boolean().optional(),
});

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireAdminSection(ADMIN_SECTION_USERS_TRUST, request);

    const { id } = await params;
    const body = await request.json();
    const validationResult = updateUserSchema.safeParse(body);

    if (!validationResult.success) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Validation failed",
            code: "VALIDATION_ERROR",
            details: validationResult.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        },
        { status: 400 }
      );
    }

    const admin = getSupabaseAdmin();
    const tenantId = await resolveAdminApiTenantId(request);

    const existingRow = await getUserRowIfAccessibleToAdminTenant(admin, tenantId, id);
    if (!existingRow) {
      return notFoundResponse("User not found");
    }

    const existingUser = existingRow as { id?: string; role?: string };

    if (validationResult.data.deactivated_at !== undefined) {
      const { assertCanManageUserSecurity, UserSecurityForbiddenError } = await import(
        "@/lib/admin/user-security-guard"
      );
      try {
        assertCanManageUserSecurity({
          actor: { id: user.id, role: String(user.role) },
          target: { id, role: existingUser.role },
          action: "deactivate",
        });
      } catch (e) {
        if (e instanceof UserSecurityForbiddenError) {
          return NextResponse.json(
            {
              data: null,
              error: { message: e.message, code: e.code },
            },
            { status: e.status },
          );
        }
        throw e;
      }
    }

    // Prevent superadmins from modifying other superadmins (except themselves)
    if (existingUser.role === "superadmin" && id !== user.id) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Cannot modify another superadmin account",
            code: "PERMISSION_DENIED",
          },
        },
        { status: 403 }
      );
    }

    const updateData: Record<string, unknown> = {};

    if (validationResult.data.full_name !== undefined) {
      updateData.full_name = validationResult.data.full_name;
    }
    if (validationResult.data.phone !== undefined) {
      updateData.phone = validationResult.data.phone;
    }
    if (validationResult.data.avatar_url !== undefined) {
      updateData.avatar_url = validationResult.data.avatar_url;
    }

    if (validationResult.data.deactivated_at !== undefined) {
      const at = validationResult.data.deactivated_at
        ? new Date(validationResult.data.deactivated_at).toISOString()
        : null;
      updateData.deactivated_at = at;
      updateData.deactivated_by = at ? 'admin' : null;
      updateData.is_active = at ? false : true;
    }

    if (validationResult.data.deactivation_reason !== undefined) {
      updateData.deactivation_reason = validationResult.data.deactivation_reason;
    }

    if (validationResult.data.email_notifications_enabled !== undefined) {
      updateData.email_notifications_enabled = validationResult.data.email_notifications_enabled;
    }
    
    if (validationResult.data.sms_notifications_enabled !== undefined) {
      updateData.sms_notifications_enabled = validationResult.data.sms_notifications_enabled;
    }
    
    if (validationResult.data.push_notifications_enabled !== undefined) {
      updateData.push_notifications_enabled = validationResult.data.push_notifications_enabled;
    }

    // Update via admin client (RLS only allows self-update + superadmin; tenant admins need bypass).
    const { data: updatedUser, error: updateError } = await admin
      .from("users")
      .update(updateData)
      .eq("id", id)
      .select()
      .single();

    if (updateError) {
      console.error("Error updating user:", updateError);
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Failed to update user",
            code: "UPDATE_ERROR",
            details: updateError.message,
          },
        },
        { status: 500 }
      );
    }

    // If user is being deactivated, also deactivate auth user
    if (updateData.deactivated_at) {
      await admin.auth.admin.updateUserById(id, {
        ban_duration: "876000h", // ~100 years (effectively permanent)
      });
    } else if (updateData.deactivated_at === null) {
      // If user is being reactivated, unban auth user
      await admin.auth.admin.updateUserById(id, {
        ban_duration: "0",
      });
    }

    const isDeactivation = !!updateData.deactivated_at;
    const isReactivation = updateData.deactivated_at === null;
    const riskLevel = isDeactivation || isReactivation ? "high" as const : "medium" as const;

    const reqMeta = extractRequestMeta(request);
    await writeAuditLog({
      actor_user_id: user.id,
      actor_role: user.role,
      action: isDeactivation ? "admin.user.suspend" : isReactivation ? "admin.user.reactivate" : "admin.user.update",
      entity_type: "user",
      entity_id: id,
      module: "users_trust",
      risk_level: riskLevel,
      retention_tier: riskLevel === "high" ? "access" : "operational",
      status: "succeeded",
      reason: validationResult.data.deactivation_reason ?? undefined,
      after_json: updateData,
      changed_fields: Object.keys(updateData),
      ip_address: reqMeta.ip_address,
      user_agent: reqMeta.user_agent,
      superadmin_bypass_used: user.role === "superadmin",
    });

    return successResponse(sanitizeUserForAdmin(updatedUser as Record<string, unknown>));
  } catch (error) {
    return handleApiError(error, "Failed to update user");
  }
}

/**
 * DELETE /api/admin/users/[id] — disabled (use POST /api/admin/compliance/purge-user with required confirmations).
 */
export async function DELETE() {
  return NextResponse.json(
    {
      data: null,
      error: {
        message:
          "Direct DELETE is disabled. Use POST /api/admin/compliance/purge-user with reason (≥20 chars), matching account email, phrase DELETE USER FOREVER, and acknowledge_irreversible: true.",
        code: "USE_COMPLIANCE_PURGE_ENDPOINT",
      },
    },
    { status: 405, headers: { Allow: "GET, PATCH" } },
  );
}
