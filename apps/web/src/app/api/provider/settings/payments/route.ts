import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  getProviderIdForUser,
  notFoundResponse,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { resourceTenantMatchesHostTenant } from "@/lib/bookings/resolve-payment-tenant";
import {
  PROVIDER_MARKET_MISMATCH_MSG,
  providerTenantMismatchResponse,
} from "@/lib/tenant/provider-matches-host";
import type { UserRole } from "@/types/beautonomi";
import { requirePermission } from "@/lib/auth/requirePermission";
import { hasPermission, isProviderOwner } from "@/lib/auth/permissions";
import { redactProviderPaymentSettings } from "@/lib/provider-settings/redact-payment-settings";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { getPaystackTerminalAvailability } from "@/lib/payments/paystack-terminal-availability";
import {
  handlePaystackTerminalSettingsPost,
  loadPaystackTerminalMobileDetail,
} from "@/lib/payments/paystack-terminal-provider-mobile-api";
import {
  normalizeTipPercentPresets,
  validateTipPercentPresetsForSave,
} from "@beautonomi/utils";
import {
  applyProviderTaxSettingsPatch,
  type ProviderTaxSettingsPatch,
} from "@/lib/provider-settings/apply-provider-tax-settings-patch";
import { resolveProviderVat } from "@/lib/tax/resolve-provider-vat";

const PROVIDER_SETTINGS_ROLES = [
  "provider_owner",
  "provider_staff",
  "provider_onboarding",
  "superadmin",
] as const satisfies readonly UserRole[];

/**
 * GET /api/provider/settings/payments
 * Return payment settings for the current provider.
 * Reads from the `providers` table (tax_rate_percent, currency, is_vat_registered, vat_number),
 * `provider_settings` table, and `provider_yoco_integrations` table.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    if (searchParams.get("paystack_terminal_detail") === "1") {
      return await loadPaystackTerminalMobileDetail(request);
    }

    const { user } = await requireRoleInApi([...PROVIDER_SETTINGS_ROLES], request);
    const supabase = await getSupabaseServer(request);
    const hostTenantId = await resolveTenantIdWithZaFallback(request);
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Get provider-level payment fields
    const admin = getSupabaseAdmin();
    const { data: provider, error: providerError } = await admin
      .from("providers")
      .select(
        "tenant_id, currency, tax_rate_percent, is_vat_registered, vat_number, requires_deposit, deposit_percentage, deposit_hold_hours, no_show_fee_enabled, no_show_fee_amount, accept_cash, accept_card, accept_online, accept_paystack_terminal, accept_paycloud, tax_inclusive, tips_enabled, tip_presets, receipt_auto_send, tips_distribution"
      )
      .eq("id", providerId)
      .single();

    if (providerError) {
      throw providerError;
    }

    if (
      !resourceTenantMatchesHostTenant(
        hostTenantId,
        (provider as { tenant_id?: string | null }).tenant_id,
      )
    ) {
      return errorResponse(PROVIDER_MARKET_MISMATCH_MSG, "TENANT_MISMATCH", 403);
    }

    const effectiveTenantId =
      (provider as { tenant_id?: string | null }).tenant_id ?? hostTenantId;
    const yocoEnabled = await isFeatureEnabledServer(FEATURE_FLAG_KEYS.PAYMENT_YOCO, effectiveTenantId);
    const paycloudEnabled = await isFeatureEnabledServer(FEATURE_FLAG_KEYS.PAYMENT_PAYCLOUD, effectiveTenantId);
    const paystackTerminalEnabled = await isFeatureEnabledServer(
      FEATURE_FLAG_KEYS.PAYMENT_PAYSTACK_VIRTUAL_TERMINAL,
      effectiveTenantId,
    );
    const tenantRegion = await getTenantRegionConfig(effectiveTenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // Get Yoco integration status
    const { data: yocoIntegration } = await supabase
      .from("provider_yoco_integrations")
      .select("is_enabled, public_key, connected_date")
      .eq("provider_id", providerId)
      .maybeSingle();

    const paystackTerminalAvailability = await getPaystackTerminalAvailability({
      supabase,
      providerId,
      tenantId: effectiveTenantId,
      accepted: provider.accept_paystack_terminal ?? false,
    });

    // Get platform settings for default tax rate
    const { data: platformSettings } = await supabase
      .from("platform_settings")
      .select("settings")
      .eq("is_active", true)
      .maybeSingle();

    const defaultTaxRate =
      platformSettings?.settings?.taxes?.default_tax_rate ?? 0;
    const resolvedVat = await resolveProviderVat(supabase, {
      tax_rate_percent: provider.tax_rate_percent ?? null,
      tax_inclusive: provider.tax_inclusive ?? null,
      is_vat_registered: provider.is_vat_registered ?? null,
      vat_number: provider.vat_number ?? null,
      tenant_id: effectiveTenantId,
      tax_rate_override_percent: null,
    });

    const result = {
      currency: provider.currency || lastResortCurrency,
      taxRatePercent: resolvedVat.registered ? resolvedVat.ratePercent : 0,
      isVatRegistered: resolvedVat.registered,
      vatNumber: resolvedVat.vatNumber,
      requiresDeposit: provider.requires_deposit ?? false,
      depositPercentage: provider.deposit_percentage ?? 0,
      depositHoldHours: Number(
        (provider as { deposit_hold_hours?: number }).deposit_hold_hours ?? 24,
      ),
      noShowFeeEnabled: provider.no_show_fee_enabled ?? false,
      noShowFeeAmount: provider.no_show_fee_amount ?? 0,
      acceptCash: provider.accept_cash ?? true,
      acceptCard: yocoEnabled ? (provider.accept_card ?? true) : false,
      acceptOnline: provider.accept_online ?? false,
      acceptPaystackTerminal: paystackTerminalEnabled
        ? (provider.accept_paystack_terminal ?? false)
        : false,
      acceptPaycloud: paycloudEnabled ? (provider.accept_paycloud ?? false) : false,
      taxInclusive: resolvedVat.inclusive,
      tipsEnabled: provider.tips_enabled ?? true,
      tipPresets: normalizeTipPercentPresets(provider.tip_presets),
      receiptAutoSend: provider.receipt_auto_send ?? true,
      tipsDistribution: provider.tips_distribution ?? "staff",
      yoco: {
        isEnabled: yocoEnabled ? (yocoIntegration?.is_enabled ?? false) : false,
        publicKey: yocoEnabled ? (yocoIntegration?.public_key || null) : null,
        connectedDate: yocoEnabled ? (yocoIntegration?.connected_date || null) : null,
        platformEnabled: yocoEnabled,
      },
      paystackTerminal: {
        // isEnabled stays true when there is >=1 active terminal (backwards compatible),
        // while `selectable` is the single source of truth for showing the payment option.
        isEnabled: paystackTerminalAvailability.activeTerminalCount > 0,
        platformEnabled: paystackTerminalAvailability.platformEnabled,
        accepted: paystackTerminalAvailability.accepted,
        selectable: paystackTerminalAvailability.selectable,
        terminals: paystackTerminalAvailability.terminals,
        selectableTerminals: paystackTerminalAvailability.selectableTerminals,
        activeTerminalCount: paystackTerminalAvailability.activeTerminalCount,
      },
      paycloud: {
        platformEnabled: paycloudEnabled,
        accepted: paycloudEnabled ? (provider.accept_paycloud ?? false) : false,
      },
      defaultTaxRate,
    };

    const ownerOrAdmin =
      user.role === "superadmin" || (await isProviderOwner(user.id, request));
    const [canProcessPayments, canEditSettings, canViewReports, canViewSales] = await Promise.all([
      hasPermission(user.id, "process_payments", undefined, request),
      hasPermission(user.id, "edit_settings", undefined, request),
      hasPermission(user.id, "view_reports", undefined, request),
      hasPermission(user.id, "view_sales", undefined, request),
    ]);
    return successResponse(
      redactProviderPaymentSettings(result, {
        canCollectCard: ownerOrAdmin || canProcessPayments,
        canSeeVatNumber: ownerOrAdmin || canEditSettings || canViewReports || canViewSales,
      }),
    );
  } catch (error) {
    return handleApiError(error, "Failed to load payment settings");
  }
}

/**
 * POST /api/provider/settings/payments
 * Paystack Terminal mobile fallback actions (`paystackTerminalAction`).
 */
export async function POST(request: NextRequest) {
  return handlePaystackTerminalSettingsPost(request);
}

/**
 * PATCH /api/provider/settings/payments
 * Update payment settings for the current provider.
 */
export async function PATCH(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi([...PROVIDER_SETTINGS_ROLES], request);
    // F3-07: staff members need edit_settings to change payment settings
    // (owners, onboarding accounts and superadmins pass the role check as before).
    if (user.role === "provider_staff") {
      const permissionCheck = await requirePermission("edit_settings", request);
      if (!permissionCheck.authorized) {
        return permissionCheck.response!;
      }
    }
    const supabase = await getSupabaseServer(request);
    const tenantId = await resolveTenantIdWithZaFallback(request);
    const body = await request.json();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const mismatch = await providerTenantMismatchResponse(supabase, tenantId, providerId);
    if (mismatch) return mismatch;

    const yocoEnabled = await isFeatureEnabledServer(FEATURE_FLAG_KEYS.PAYMENT_YOCO, tenantId);
    const paycloudEnabled = await isFeatureEnabledServer(FEATURE_FLAG_KEYS.PAYMENT_PAYCLOUD, tenantId);
    const paystackTerminalEnabled = await isFeatureEnabledServer(
      FEATURE_FLAG_KEYS.PAYMENT_PAYSTACK_VIRTUAL_TERMINAL,
      tenantId,
    );

    const updates: Record<string, any> = {};

    if (body.currency !== undefined) {
      updates.currency = body.currency;
    }
    if (body.requiresDeposit !== undefined) {
      updates.requires_deposit = body.requiresDeposit;
    }
    if (body.depositPercentage !== undefined) {
      updates.deposit_percentage = Number(body.depositPercentage);
    }
    if (body.depositHoldHours !== undefined) {
      const hours = Math.round(Number(body.depositHoldHours));
      if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
        return errorResponse(
          "depositHoldHours must be between 1 and 168",
          "VALIDATION_ERROR",
          400,
        );
      }
      updates.deposit_hold_hours = hours;
    }
    if (body.noShowFeeEnabled !== undefined) {
      updates.no_show_fee_enabled = body.noShowFeeEnabled;
    }
    if (body.noShowFeeAmount !== undefined) {
      updates.no_show_fee_amount = Number(body.noShowFeeAmount);
    }
    if (body.acceptCash !== undefined) {
      updates.accept_cash = body.acceptCash;
    }
    if (body.acceptCard !== undefined) {
      updates.accept_card = yocoEnabled ? body.acceptCard : false;
    }
    if (body.acceptOnline !== undefined) {
      updates.accept_online = body.acceptOnline;
    }
    if (body.acceptPaystackTerminal !== undefined) {
      updates.accept_paystack_terminal = paystackTerminalEnabled ? body.acceptPaystackTerminal : false;
    }
    if (body.acceptPaycloud !== undefined) {
      updates.accept_paycloud = paycloudEnabled ? body.acceptPaycloud : false;
    }
    if (body.tipsEnabled !== undefined) {
      updates.tips_enabled = body.tipsEnabled;
    }
    if (body.tipPresets !== undefined) {
      const validated = validateTipPercentPresetsForSave(body.tipPresets);
      if (!validated) {
        return errorResponse(
          "tipPresets must be an array of 1 to 5 numbers, each greater than 0 and at most 100",
          "VALIDATION_ERROR",
          400,
        );
      }
      updates.tip_presets = validated;
    }
    if (body.receiptAutoSend !== undefined) {
      updates.receipt_auto_send = body.receiptAutoSend;
    }
    if (body.tipsDistribution !== undefined) {
      updates.tips_distribution = body.tipsDistribution;
    }

    // VAT rate is derived from the country tax_rates table; a client-sent taxRatePercent is ignored.
    const taxPatch: ProviderTaxSettingsPatch = {};
    if (body.isVatRegistered !== undefined) taxPatch.is_vat_registered = Boolean(body.isVatRegistered);
    if (body.vatNumber !== undefined) taxPatch.vat_number = body.vatNumber || null;
    if (body.taxInclusive !== undefined) taxPatch.tax_inclusive = Boolean(body.taxInclusive);
    if (Object.keys(taxPatch).length > 0) {
      const taxResult = await applyProviderTaxSettingsPatch(supabase, providerId, taxPatch);
      if (taxResult.ok === false) {
        return errorResponse(taxResult.message, taxResult.code, taxResult.status);
      }
    }

    const admin = getSupabaseAdmin();
    if (Object.keys(updates).length > 0) {
      const { error: updateError } = await supabase
        .from("providers")
        .update(updates)
        .eq("id", providerId);
      if (updateError) throw updateError;
    }

    const { data, error } = await admin
      .from("providers")
      .select(
        "tenant_id, currency, tax_rate_percent, is_vat_registered, vat_number, requires_deposit, deposit_percentage, deposit_hold_hours, no_show_fee_enabled, no_show_fee_amount, accept_cash, accept_card, accept_online, accept_paystack_terminal, accept_paycloud, tax_inclusive, tips_enabled, tip_presets, receipt_auto_send, tips_distribution"
      )
      .eq("id", providerId)
      .single();
    if (error) throw error;
    const provider = data as Record<string, unknown>;

    const onlineBookingUpdates: Record<string, any> = {};
    if (body.requiresDeposit !== undefined) {
      onlineBookingUpdates.deposit_required = body.requiresDeposit;
    }
    if (body.depositPercentage !== undefined) {
      onlineBookingUpdates.deposit_percent = Number(body.depositPercentage);
    }
    if (Object.keys(onlineBookingUpdates).length > 0) {
      const { error: onlineBookingError } = await supabase
        .from("provider_online_booking_settings")
        .upsert(
          {
            provider_id: providerId,
            ...onlineBookingUpdates,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "provider_id" },
        );
      if (onlineBookingError) {
        throw onlineBookingError;
      }
    }

    return successResponse(provider);
  } catch (error) {
    return handleApiError(error, "Failed to update payment settings");
  }
}
