/**
 * GET /api/public/booking-holds/[id]
 *
 * Fetch a booking hold for continuation (after auth).
 * Returns hold if active and not expired.
 */

import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { getSupabaseServer } from "@/lib/supabase/server";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { getCancellationPolicy } from "@/lib/bookings/cancellation-policy";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { getPaymentFeatureFlagsForTenant } from "@/lib/subscriptions/entitlements";
import { getPaymentProviderForTenant } from "@/lib/payments/provider/registry";
import { fetchScopedSingle } from "@/lib/tenant/scoped-overrides";
import { getRequestNowAvailability } from "@/lib/on-demand/request-now-availability";
import { withNoStore } from "@/lib/http/no-store";
import { resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import { getPlatformPaymentTypesForTenant } from "@/lib/payments/platform-payment-types";
import { normalizeTipPercentPresets } from "@beautonomi/utils";

/** Hold state is per-session; responses are `Cache-Control: no-store` (never edge-cached). */
export const GET = withNoStore(handleGet);

async function handleGet(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id) {
      return handleApiError(
        new Error("Hold ID is required"),
        "Hold ID is required",
        "VALIDATION_ERROR",
        400
      );
    }

    const tenantRes = await requirePublicTenant(request);
    if (tenantRes instanceof Response) {
      return tenantRes;
    }
    const { tenantId } = tenantRes;

    const supabase = getSupabaseAdmin();

    const { data: hold, error } = await supabase
      .from("booking_holds")
      .select(
        "id, provider_id, staff_id, booking_services_snapshot, start_at, end_at, location_type, location_id, address_snapshot, hold_status, expires_at, created_by_user_id, guest_fingerprint_hash, metadata, created_at, providers!inner(slug, tenant_id)"
      )
      .eq("id", id)
      .eq("providers.tenant_id", tenantId)
      .single();

    if (error || !hold) {
      return handleApiError(
        new Error("Hold not found"),
        "Hold not found or expired",
        "NOT_FOUND",
        404
      );
    }

    const metadataEarly = (hold.metadata as Record<string, unknown>) || {};
    const consumedBookingId =
      typeof metadataEarly.booking_id === "string" && metadataEarly.booking_id.trim()
        ? metadataEarly.booking_id.trim()
        : null;
    let checkoutResumable = false;
    let resumePaymentStatus: string | null = null;
    let skipHoldExpiry = false;
    let resumeUserId: string | null = null;

    const consumedInactive = () =>
      handleApiError(
        new Error("This slot is no longer available."),
        "This slot is no longer available.",
        "HOLD_INACTIVE",
        410,
      );

    if (hold.hold_status === "consumed") {
      // Only the booking customer may resume; everyone else gets the same public 410 with no booking id.
      if (!consumedBookingId) return consumedInactive();
      const authClient = await getSupabaseServer(request);
      const {
        data: { user },
      } = await authClient.auth.getUser();
      if (!user?.id) {
        return handleApiError(
          new Error("Please sign in to continue this payment"),
          "Please sign in to continue this payment",
          "AUTH_REQUIRED",
          401,
        );
      }
      resumeUserId = user.id;
      const { data: bookingRow } = await supabase
        .from("bookings")
        .select("id, status, payment_status, customer_id")
        .eq("id", consumedBookingId)
        .eq("customer_id", user.id)
        .maybeSingle();
      if (!bookingRow) return consumedInactive();
      // Pure read: the gateway probe and hosted-checkout refresh happen on the consume replay.
      const bookingStatus = String((bookingRow as { status?: string | null }).status ?? "").toLowerCase();
      const payStatus = String((bookingRow as { payment_status?: string | null }).payment_status ?? "").toLowerCase();
      const alreadyPaid = payStatus === "paid" || payStatus === "succeeded";
      const payable =
        (bookingStatus === "pending_payment" || bookingStatus === "pending" || bookingStatus === "confirmed") &&
        payStatus === "pending";
      if (!alreadyPaid && !payable) {
        return handleApiError(
          new Error("This checkout is no longer available. Please start a new booking."),
          "This checkout is no longer available. Please start a new booking.",
          "CHECKOUT_NO_LONGER_PAYABLE",
          410,
        );
      }
      checkoutResumable = payable;
      resumePaymentStatus = payStatus;
      skipHoldExpiry = true;
    } else if (hold.hold_status !== "active" && hold.hold_status !== "consuming") {
      const inactiveMessage =
        hold.hold_status === "expired"
          ? "Your hold has expired. Please select a new time."
          : "This slot is no longer available.";
      return handleApiError(
        new Error(inactiveMessage),
        inactiveMessage,
        "HOLD_INACTIVE",
        410
      );
    }

    const expiresAt = new Date(hold.expires_at);
    if (!skipHoldExpiry && expiresAt < new Date()) {
      await supabase
        .from("booking_holds")
        .update({ hold_status: "expired", consuming_at: null })
        .eq("id", hold.id)
        .in("hold_status", ["active", "consuming"]);
      return handleApiError(
        new Error("Your hold has expired. Please select a new time."),
        "Your hold has expired. Please select a new time.",
        "HOLD_EXPIRED",
        410
      );
    }

    const metadata = metadataEarly as Record<string, any>;
    const packageIdFromMetadata =
      typeof metadata.package_id === "string" && metadata.package_id.trim()
        ? metadata.package_id.trim()
        : typeof metadata.primary_package_id === "string" && metadata.primary_package_id.trim()
          ? metadata.primary_package_id.trim()
          : undefined;
    const staffNameFromSolo =
      !hold.staff_id && metadata.public_booking_staff_id
        ? (metadata.solo_staff_display_name as string | undefined)
        : undefined;
    const providerSlug = (hold.providers as { slug?: string } | null)?.slug ?? null;

    const locationType = (hold.location_type === "at_home" ? "at_home" : "at_salon") as "at_salon" | "at_home";

    const [
      { data: obSettings },
      requestNow,
      { data: providerRow },
      tenantRegion,
      cancellationPolicyRow,
      paymentFlags,
    ] = await Promise.all([
      supabase
        .from("provider_online_booking_settings")
        .select("on_demand_accept_enabled")
        .eq("provider_id", hold.provider_id)
        .maybeSingle(),
      getRequestNowAvailability({
        tenantId,
        role: "customer",
        surface: "customer",
      }),
      supabase
        .from("providers")
        .select(
          "tips_enabled, tip_presets, currency, timezone, no_show_fee_enabled, no_show_fee_amount, requires_deposit, deposit_percentage, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number, customer_fee_config_id, accept_online, accept_cash",
        )
        .eq("id", hold.provider_id)
        .eq("tenant_id", tenantId)
        .maybeSingle(),
      getTenantRegionConfig(tenantId),
      getCancellationPolicy(supabase, hold.provider_id, locationType),
      getPaymentFeatureFlagsForTenant(tenantId),
    ]);

    const provider_on_demand_accept_enabled = Boolean(
      requestNow.enabled && obSettings?.on_demand_accept_enabled,
    );

    const tenantDefaultCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    const tips_enabled = Boolean((providerRow as any)?.tips_enabled ?? true);
    const tip_presets = normalizeTipPercentPresets((providerRow as any)?.tip_presets);
    const prov = providerRow as {
      currency?: string;
      no_show_fee_enabled?: boolean;
      no_show_fee_amount?: number | null;
      requires_deposit?: boolean | null;
      deposit_percentage?: number | null;
    } | null;

    const requiresDeposit = Boolean(prov?.requires_deposit);
    const depositPctRaw = prov?.deposit_percentage;
    const depositPercentage =
      depositPctRaw != null && !Number.isNaN(Number(depositPctRaw))
        ? Number(depositPctRaw)
        : requiresDeposit
          ? 30
          : 0;

    const { buildPublicPolicyView } = await import("@/lib/bookings/public-policy-view");
    const policyView = buildPublicPolicyView({
      policy: cancellationPolicyRow,
      provider: {
        requires_deposit: prov?.requires_deposit,
        deposit_percentage: prov?.deposit_percentage,
        no_show_fee_enabled: prov?.no_show_fee_enabled,
        no_show_fee_amount: prov?.no_show_fee_amount,
        currency: prov?.currency ?? tenantDefaultCurrency,
      },
    });
    const cancellation_policy = {
      cancellation_window_hours: policyView.cancellationWindowHours ?? cancellationPolicyRow.hours_before_cutoff,
      grace_window_minutes: policyView.graceWindowMinutes ?? cancellationPolicyRow.grace_window_minutes,
      policy_text: policyView.policyText ?? cancellationPolicyRow.policy_text,
      late_refund_percentage: policyView.lateRefundPercentage ?? 0,
      fee_amount:
        cancellationPolicyRow.fee_amount != null && Number(cancellationPolicyRow.fee_amount) > 0
          ? Number(cancellationPolicyRow.fee_amount)
          : undefined,
      fee_type: cancellationPolicyRow.fee_type as "fixed" | "percentage" | undefined,
      currency: prov?.currency ?? tenantDefaultCurrency,
      no_show_fee_enabled: Boolean(prov?.no_show_fee_enabled),
      no_show_fee_amount:
        prov?.no_show_fee_amount != null && prov.no_show_fee_enabled
          ? Number(prov.no_show_fee_amount)
          : undefined,
    };

    const resolvedVat = await resolveProviderVat(supabase, {
      tax_rate_percent: (providerRow as { tax_rate_percent?: number | null } | null)?.tax_rate_percent ?? null,
      tax_inclusive: (providerRow as { tax_inclusive?: boolean | null } | null)?.tax_inclusive ?? null,
      is_vat_registered: (providerRow as { is_vat_registered?: boolean | null } | null)?.is_vat_registered ?? null,
      vat_number: (providerRow as { vat_number?: string | null } | null)?.vat_number ?? null,
      tenant_id: tenantId,
      tax_rate_override_percent: null,
    });
    const providerTaxRate = resolvedVat.ratePercent;
    const taxInclusive = resolvedVat.inclusive;

    // Resolve customer-paid Platform Fee config (same priority as validate-booking / platform-fees API)
    let serviceFeeConfig = {
      type: "fixed" as string,
      percentage: 0,
      fixed: 0,
      show: false,
      min_booking_amount: 0,
      max_fee_amount: null as number | null,
    };
    try {
      const customerFeeConfigId = (providerRow as any)?.customer_fee_config_id;
      if (customerFeeConfigId) {
        const { data: feeConfig } = await supabase
          .from("platform_fee_config")
          .select(
            "fee_type, fee_percentage, fee_fixed_amount, min_booking_amount, max_fee_amount, applies_to, is_active"
          )
          .eq("id", customerFeeConfigId)
          .eq("is_active", true)
          .maybeSingle();
        if (feeConfig) {
          const isPercentage = feeConfig.fee_type === "percentage";
          serviceFeeConfig = {
            type: isPercentage ? "percentage" : "fixed",
            percentage: isPercentage ? Number(feeConfig.fee_percentage || 0) : 0,
            fixed: isPercentage ? 0 : Number(feeConfig.fee_fixed_amount || 0),
            show: true,
            min_booking_amount: Number(feeConfig.min_booking_amount || 0),
            max_fee_amount:
              feeConfig.max_fee_amount == null
                ? null
                : Number(feeConfig.max_fee_amount || 0),
          };
        }
      }
      if (!serviceFeeConfig.show && serviceFeeConfig.percentage === 0 && serviceFeeConfig.fixed === 0) {
        const scoped = await fetchScopedSingle<Record<string, unknown>>({
          supabase,
          table: "platform_settings",
          tenantId,
          select: "settings",
          apply: (q: any) => q.eq("is_active", true),
          orderBy: { column: "updated_at", ascending: false },
        });
        const settings = (scoped.data as { settings?: Record<string, unknown> } | null)?.settings;
        const payoutSettings = (settings as Record<string, any> | undefined)?.payouts as Record<string, any> | undefined;
        if (payoutSettings) {
          serviceFeeConfig = {
            type: (payoutSettings.platform_service_fee_type as string) || "fixed",
            percentage: (payoutSettings.platform_service_fee_percentage as number) ?? 0,
            fixed: (payoutSettings.platform_service_fee_fixed as number) ?? 0,
            show: (payoutSettings.show_service_fee_to_customer as boolean) !== false,
            min_booking_amount: Number(payoutSettings.platform_service_fee_min_booking_amount ?? 0),
            max_fee_amount:
              payoutSettings.platform_service_fee_max_amount == null
                ? null
                : Number(payoutSettings.platform_service_fee_max_amount ?? 0),
          };
        }
      }
    } catch {
      // Non-critical — checkout will still work; server calculates the authoritative total
    }

    const platformPaymentTypes = await getPlatformPaymentTypesForTenant(supabase, tenantId);

    const { loadUnpaidCheckout } = await import("@/lib/bookings/load-unpaid-checkout");
    const resume =
      checkoutResumable && consumedBookingId && resumeUserId
        ? await loadUnpaidCheckout(supabase, {
            bookingId: consumedBookingId,
            userId: resumeUserId,
            taxInclusive,
          })
        : null;

    const addonIdsMeta = Array.isArray(metadata.addon_ids)
      ? (metadata.addon_ids as unknown[]).filter((id): id is string => typeof id === "string")
      : [];
    const productLinesMeta = Array.isArray(metadata.product_lines)
      ? (metadata.product_lines as Array<{
          product_id?: string;
          product_variant_id?: string | null;
          quantity?: number;
        }>)
      : [];
    let cart_extras: { addons: unknown[]; products: unknown[] } | undefined;
    if (!checkoutResumable && (addonIdsMeta.length > 0 || productLinesMeta.length > 0)) {
      const { data: addonRows } =
        addonIdsMeta.length > 0
          ? await supabase
              .from("offerings")
              .select("id, title, price, duration_minutes, currency")
              .in("id", addonIdsMeta)
              .eq("provider_id", hold.provider_id)
              .eq("service_type", "addon")
              .eq("is_active", true)
          : { data: [] as unknown[] };
      const productIdsFromMeta = [
        ...new Set(productLinesMeta.map((p) => p.product_id).filter(Boolean)),
      ] as string[];
      const { data: productRows } =
        productIdsFromMeta.length > 0
          ? await supabase
              .from("products")
              .select("id, name, retail_price, currency")
              .in("id", productIdsFromMeta)
              .eq("provider_id", hold.provider_id)
              .eq("is_active", true)
          : { data: [] as unknown[] };
      const variantIdsFromMeta = [
        ...new Set(productLinesMeta.map((p) => p.product_variant_id).filter(Boolean)),
      ] as string[];
      const { data: variantRows } =
        variantIdsFromMeta.length > 0
          ? await supabase
              .from("product_variants")
              .select("id, product_id, retail_price")
              .in("id", variantIdsFromMeta)
          : { data: [] as unknown[] };
      const variantById = new Map(
        ((variantRows ?? []) as Array<{ id: string; product_id: string; retail_price?: unknown }>).map(
          (v) => [v.id, v] as const,
        ),
      );
      type ProductExtraRow = { id: string; name?: unknown; retail_price?: unknown; currency?: string };
      const productById = new Map(
        ((productRows ?? []) as ProductExtraRow[]).map((p) => [p.id, p as Record<string, unknown>]),
      );
      const currencyForExtras = (providerRow as { currency?: string } | null)?.currency ?? tenantDefaultCurrency;
      type AddonExtraRow = {
        id: string;
        title: string;
        price?: unknown;
        duration_minutes?: unknown;
        currency?: string;
      };
      cart_extras = {
        addons: ((addonRows ?? []) as AddonExtraRow[]).map((a) => ({
          id: a.id,
          title: a.title,
          price: Number(a.price || 0),
          duration_minutes: Number(a.duration_minutes || 0),
          currency: a.currency ?? currencyForExtras,
        })),
        products: productLinesMeta
          .map((line) => {
            const prod = line.product_id ? productById.get(line.product_id) : undefined;
            if (!prod || !line.product_id) return null;
            const variant = line.product_variant_id ? variantById.get(line.product_variant_id) : undefined;
            if (line.product_variant_id && variant?.product_id !== line.product_id) return null;
            // Same rule as validate-booking: a variant without its own price uses the parent price.
            const variantPrice = Number(variant?.retail_price ?? 0);
            const unit = variantPrice > 0 ? variantPrice : Number(prod.retail_price ?? 0);
            const qty = Number(line.quantity ?? 1);
            return {
              product_id: line.product_id,
              product_variant_id: line.product_variant_id ?? null,
              name: prod.name,
              unit_price: unit,
              quantity: qty,
              currency: (prod.currency as string) ?? currencyForExtras,
            };
          })
          .filter(Boolean),
      };
    }

    return successResponse({
      /** ISO time from server — use with client `Date.now()` to correct clock skew for hold countdowns. */
      server_now: new Date().toISOString(),
      hold_id: hold.id,
      booking_id: hold.hold_status === "consumed" ? consumedBookingId ?? undefined : undefined,
      checkout_resumable: checkoutResumable,
      resume: resume ?? undefined,
      cart_extras,
      payment_status: resumePaymentStatus ?? undefined,
      provider_id: hold.provider_id,
      provider_slug: providerSlug,
      /** IANA zone (e.g. Africa/Johannesburg). Clients format the slot in this zone, not the device zone. */
      provider_timezone:
        (providerRow as { timezone?: string | null } | null)?.timezone?.trim() || null,
      staff_id: hold.staff_id,
      staff_name: staffNameFromSolo,
      booking_services_snapshot: hold.booking_services_snapshot,
      start_at: hold.start_at,
      end_at: hold.end_at,
      location_type: hold.location_type,
      location_id: hold.location_id,
      address_snapshot: hold.address_snapshot,
      hold_status: hold.hold_status,
      expires_at: hold.expires_at,
      metadata: hold.metadata,
      package_id: packageIdFromMetadata,
      travel_fee: metadata.travel_fee != null ? Number(metadata.travel_fee) : undefined,
      travel_distance_km: metadata.travel_distance_km != null ? Number(metadata.travel_distance_km) : undefined,
      provider_on_demand_accept_enabled,
      tips_enabled,
      tip_presets,
      cancellation_policy,
      deposit_required: requiresDeposit,
      deposit_percentage: depositPercentage,
      payment_paystack: paymentFlags.payment_paystack,
      payment_gateway: (await getPaymentProviderForTenant(tenantId))?.provider.id ?? "paystack",
      payment_wallet: paymentFlags.payment_wallet,
      gift_cards: paymentFlags.gift_cards,
      provider_accepts_online: (providerRow as { accept_online?: boolean | null })?.accept_online ?? true,
      provider_accepts_cash: (providerRow as { accept_cash?: boolean | null })?.accept_cash ?? true,
      cash_enabled_on_platform: platformPaymentTypes.cash === true,
      tax_rate_percent: providerTaxRate,
      tax_inclusive: taxInclusive,
      service_fee_config: serviceFeeConfig,
    });
  } catch (error) {
    return handleApiError(error, "Failed to fetch booking hold");
  }
}
