/**
 * Server-only Config Service — composes safe configuration across sources.
 * Never returns secret keys; all shapes are whitelisted.
 */

import { featureFlagRolloutBucket } from "@/lib/server/feature-flag-rollout-bucket";
import { loadAgentOperationalState } from "@/lib/agents/config-loader";
import { SUPPORT_ASSISTANT_AGENT_KEY } from "@/lib/support/support-assistant/availability";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolvePublicAuthPolicyForTenant } from "@/lib/config/resolve-public-auth-policy";
import { publicCaptchaConfig } from "@/lib/auth/public-captcha-config";
import type {
  PublicConfigBundle,
  GetPublicConfigBundleParams,
  ResolveFlagsForUserParams,
  ResolvedFlag,
  SafeAmplitudeConfig,
  SafeThirdPartyConfig,
  SafeBrandingConfig,
  SafeOnDemandModuleConfig,
  SafeAiModuleConfig,
  SafeAdsModuleConfig,
  SafeRankingModuleConfig,
  SafeDistanceModuleConfig,
  SafeSumsubModuleConfig,
  SafeAuraModuleConfig,
  SafeSafetyModuleConfig,
  SafeSupportAssistantModuleConfig,
  SafeAgentModuleConfig,
  SafeVerificationPolicy,
  SafeIdentityVerificationModuleConfig,
  TenantRegionMeta,
} from "./types";
import { mergeGlobalAndTenantFeatureFlags } from "./merge-feature-flags";
import { resolveVerificationPolicy } from "@/lib/verification/verification-policy";
import { resolveAgeAssurancePolicy } from "@/lib/age-assurance/age-policy";
import type { SafeContentSafetyPolicy } from "@/lib/config/types";

const DEFAULT_AMPLITUDE: SafeAmplitudeConfig = {
  api_key_public: null,
  environment: "production",
  enabled_client_portal: false,
  enabled_provider_portal: false,
  enabled_admin_portal: false,
  guides_enabled: false,
  surveys_enabled: false,
  sampling_rate: 1,
  debug_mode: false,
};

const DEFAULT_BRANDING: SafeBrandingConfig = {
  site_name: "Beautonomi",
  logo_url: "/images/logo.svg",
  favicon_url: "/icon.svg",
  primary_color: "#FF0077",
  secondary_color: "#D60565",
};

const DEFAULT_ON_DEMAND: SafeOnDemandModuleConfig = {
  enabled: false,
  ringtone_asset_path: null,
  ring_duration_seconds: 20,
  ring_repeat: true,
  normal_booking_ringtone_asset_path: null,
  normal_booking_ring_duration_seconds: 20,
  normal_booking_ring_repeat: true,
  waiting_screen_timeout_seconds: 45,
  provider_accept_window_seconds: 30,
  ui_copy: {},
};

const DEFAULT_AGENT_MODULE: SafeAgentModuleConfig = {
  enabled: false,
  shadow_mode: true,
};

const DEFAULT_AI_MODULE: SafeAiModuleConfig = {
  enabled: false,
  sampling_rate: 0,
  cache_ttl_seconds: 86400,
  default_model_tier: "cheap",
  max_tokens: 600,
  temperature: 0.3,
  daily_budget_credits: 0,
  per_provider_calls_per_day: 0,
  per_user_calls_per_day: 0,
};

/**
 * Deterministic rollout: hash(userId + flagKey) -> 0..99; compare to rollout_percent.
 * Superadmin always passes. If userId missing, treat as 0 unless enabled and platform-wide public allowed.
 */
export function resolveFlagsForUser(params: ResolveFlagsForUserParams): Record<string, ResolvedFlag> {
  const { flags, userId, role, platform, appVersion, environment } = params;
  const result: Record<string, ResolvedFlag> = {};
  const isSuperadmin = role === "superadmin";

  for (const flag of flags) {
    let enabled = flag.enabled;

    if (!enabled) {
      result[flag.feature_key] = {
        enabled: false,
        rollout_percent: flag.rollout_percent ?? 100,
        platforms_allowed: flag.platforms_allowed ?? null,
        roles_allowed: flag.roles_allowed ?? null,
        min_app_version: flag.min_app_version ?? null,
        environments_allowed: flag.environments_allowed ?? null,
      };
      continue;
    }

    if (isSuperadmin) {
      result[flag.feature_key] = {
        enabled: true,
        rollout_percent: flag.rollout_percent ?? 100,
        platforms_allowed: flag.platforms_allowed ?? null,
        roles_allowed: flag.roles_allowed ?? null,
        min_app_version: flag.min_app_version ?? null,
        environments_allowed: flag.environments_allowed ?? null,
      };
      continue;
    }

    if (flag.platforms_allowed?.length && !flag.platforms_allowed.includes(platform)) {
      enabled = false;
    }
    if (flag.roles_allowed?.length && role && !flag.roles_allowed.includes(role)) {
      enabled = false;
    }
    if (flag.environments_allowed?.length && !flag.environments_allowed.includes(environment)) {
      enabled = false;
    }
    if (flag.min_app_version && appVersion) {
      if (compareSemver(appVersion, flag.min_app_version) < 0) {
        enabled = false;
      }
    }

    if (enabled && (flag.rollout_percent ?? 100) < 100) {
      if (!userId) {
        enabled = false;
      } else {
        const bucket = featureFlagRolloutBucket(userId, flag.feature_key);
        if (bucket >= (flag.rollout_percent ?? 0)) {
          enabled = false;
        }
      }
    }

    result[flag.feature_key] = {
      enabled,
      rollout_percent: flag.rollout_percent ?? 100,
      platforms_allowed: flag.platforms_allowed ?? null,
      roles_allowed: flag.roles_allowed ?? null,
      min_app_version: flag.min_app_version ?? null,
      environments_allowed: flag.environments_allowed ?? null,
    };
  }

  return result;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

/** Keys from `region_settings.settings` that are safe to ship to web/mobile clients (no secrets). */
const PUBLIC_REGION_SETTING_KEYS = new Set([
  "support_email",
  "help_center_url",
  "marketing_tagline",
  "app_store_url",
  "play_store_url",
  /** Public key only; never put secret keys in region_settings. */
  "paystack_public_key",
  "stripe_publishable_key",
]);

function pickPublicRegionSettings(
  rs: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!rs) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_REGION_SETTING_KEYS) {
    if (k in rs && rs[k] !== undefined) {
      out[k] = rs[k];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Load and return the full public config bundle. No secrets.
 */
export async function getPublicConfigBundle(params: GetPublicConfigBundleParams): Promise<PublicConfigBundle> {
  const {
    platform,
    environment,
    appVersion = null,
    role = null,
    userId = null,
    tenantId = null,
  } = params;

  const supabase = getSupabaseAdmin();
  const fetched_at = new Date().toISOString();

  const results = await Promise.allSettled([
    supabase.from("amplitude_integration_config").select("api_key_public, environment, enabled_client_portal, enabled_provider_portal, enabled_admin_portal, guides_enabled, surveys_enabled, sampling_rate, debug_mode").eq("environment", environment).maybeSingle(),
    supabase.from("platform_settings").select("settings").eq("is_active", true).limit(1).maybeSingle(),
    supabase
      .from("feature_flags")
      .select("feature_key, enabled, rollout_percent, platforms_allowed, roles_allowed, min_app_version, environments_allowed")
      .is("tenant_id", null),
    supabase.from("on_demand_module_config").select("*").eq("environment", environment).maybeSingle(),
    supabase.from("ai_module_config").select("*").eq("environment", environment).maybeSingle(),
    supabase.from("ads_module_config").select("*").eq("environment", environment).maybeSingle(),
    supabase.from("ranking_module_config").select("*").eq("environment", environment).maybeSingle(),
    supabase.from("distance_module_config").select("*").eq("environment", environment).maybeSingle(),
    // Sumsub removed — no DB lookup. Placeholder keeps result indices stable;
    // the bundle still emits a deprecated `sumsub: { enabled: false }` for
    // backward compatibility with published mobile clients.
    Promise.resolve({ data: null, error: null }),
    import("@/lib/config/load-aura-integration-config")
      .then(({ loadAuraIntegrationConfig }) => loadAuraIntegrationConfig(environment, tenantId ?? null))
      .then((row) => ({ data: row ? { enabled: row.enabled } : null, error: null }))
      .catch(() => ({ data: null, error: new Error("aura_failed") })),
    supabase.from("safety_module_config").select("*").eq("environment", environment).maybeSingle(),
  ]);

  const amplitudeRes = results[0].status === "fulfilled" ? results[0].value : { data: null, error: new Error("failed") };
  const platformSettingsRes = results[1].status === "fulfilled" ? results[1].value : { data: null, error: null };
  const featureFlagsRejected = results[2].status === "rejected";
  const featureFlagsRes =
    results[2].status === "fulfilled" ? results[2].value : { data: [], error: new Error("feature_flags_failed") };
  const flagsUnavailable = featureFlagsRejected || Boolean(featureFlagsRes.error);
  const onDemandRes = results[3].status === "fulfilled" ? results[3].value : { data: null, error: null };
  const aiModuleRes = results[4].status === "fulfilled" ? results[4].value : { data: null, error: null };
  const adsRes = results[5].status === "fulfilled" ? results[5].value : { data: null, error: null };
  const rankingRes = results[6].status === "fulfilled" ? results[6].value : { data: null, error: null };
  const distanceRes = results[7].status === "fulfilled" ? results[7].value : { data: null, error: null };
  const sumsubRes = results[8].status === "fulfilled" ? results[8].value : { data: null, error: null };
  const auraRes = results[9].status === "fulfilled" ? results[9].value : { data: null, error: null };
  const safetyRes = results[10].status === "fulfilled" ? results[10].value : { data: null, error: null };

  const amplitude: SafeAmplitudeConfig = amplitudeRes.data
    ? {
        api_key_public: amplitudeRes.data.api_key_public ?? null,
        environment: amplitudeRes.data.environment ?? environment,
        enabled_client_portal: amplitudeRes.data.enabled_client_portal ?? false,
        enabled_provider_portal: amplitudeRes.data.enabled_provider_portal ?? false,
        enabled_admin_portal: amplitudeRes.data.enabled_admin_portal ?? false,
        guides_enabled: amplitudeRes.data.guides_enabled ?? false,
        surveys_enabled: amplitudeRes.data.surveys_enabled ?? false,
        sampling_rate: Number(amplitudeRes.data.sampling_rate ?? 1),
        debug_mode: environment === "production" ? false : (amplitudeRes.data.debug_mode ?? false),
      }
    : { ...DEFAULT_AMPLITUDE, environment };

  const settings = (platformSettingsRes.data as { settings?: Record<string, any> } | null)?.settings;
  const third_party: SafeThirdPartyConfig = {};
  if (settings?.onesignal && (settings.onesignal as { enabled?: boolean }).enabled) {
    const o = settings.onesignal as { app_id?: string; safari_web_id?: string };
    third_party.onesignal = { enabled: true, app_id: o.app_id, safari_web_id: o.safari_web_id };
  }
  if (settings?.mapbox && (settings.mapbox as { enabled?: boolean }).enabled) {
    const m = settings.mapbox as { public_token?: string };
    third_party.mapbox = { enabled: true, public_token: m.public_token };
  }

  let branding: SafeBrandingConfig = settings?.branding
    ? {
        site_name: (settings.branding as SafeBrandingConfig).site_name ?? DEFAULT_BRANDING.site_name,
        logo_url: (settings.branding as SafeBrandingConfig).logo_url ?? DEFAULT_BRANDING.logo_url,
        favicon_url: (settings.branding as SafeBrandingConfig).favicon_url ?? DEFAULT_BRANDING.favicon_url,
        primary_color: (settings.branding as SafeBrandingConfig).primary_color ?? DEFAULT_BRANDING.primary_color,
        secondary_color: (settings.branding as SafeBrandingConfig).secondary_color ?? DEFAULT_BRANDING.secondary_color,
      }
    : DEFAULT_BRANDING;

  let tenantSlug: string | undefined;
  let tenantSettingsOverlay: Record<string, unknown> | undefined;
  let tenantRegionMeta: TenantRegionMeta | undefined;
  let regionSettingsPublic: Record<string, unknown> | undefined;
  if (tenantId) {
    const [{ data: tsRow }, { data: tRow }, tenantRegionConfig] = await Promise.all([
      supabase.from("tenant_settings").select("settings").eq("tenant_id", tenantId).maybeSingle(),
      supabase.from("tenants").select("slug").eq("id", tenantId).maybeSingle(),
      getTenantRegionConfig(tenantId),
    ]);
    tenantSlug = (tRow as { slug?: string } | null)?.slug;
    const ts = (tsRow as { settings?: Record<string, unknown> } | null)?.settings;
    if (ts && typeof ts === "object") {
      tenantSettingsOverlay = ts;
      const tb = ts.branding as Partial<SafeBrandingConfig> | undefined;
      if (tb && typeof tb === "object") {
        branding = {
          site_name: tb.site_name ?? branding.site_name,
          logo_url: tb.logo_url ?? branding.logo_url,
          favicon_url: tb.favicon_url ?? branding.favicon_url,
          primary_color: tb.primary_color ?? branding.primary_color,
          secondary_color: tb.secondary_color ?? branding.secondary_color,
        };
      }
      const tos = ts.onesignal as { enabled?: boolean; app_id?: string; safari_web_id?: string } | undefined;
      if (tos?.enabled) {
        third_party.onesignal = {
          enabled: true,
          app_id: tos.app_id,
          safari_web_id: tos.safari_web_id,
        };
      }
      const tm = ts.mapbox as { enabled?: boolean; public_token?: string } | undefined;
      if (tm?.enabled && tm.public_token) {
        third_party.mapbox = { enabled: true, public_token: tm.public_token };
      }
    }
    if (tenantRegionConfig) {
      let gatewayName: string | undefined;
      let gatewayNativeMinVersion: string | undefined;
      if (tenantRegionConfig.regionId) {
        try {
          const { getPrimaryOnlinePaymentGatewayForRegion } = await import(
            "@/lib/regions/payment-gateways"
          );
          const gw = await getPrimaryOnlinePaymentGatewayForRegion(tenantRegionConfig.regionId);
          if (gw?.gateway) {
            gatewayName = gw.gateway.trim().toLowerCase();
            const minV = gw.config?.native_min_version;
            if (typeof minV === "string" && minV.trim()) {
              gatewayNativeMinVersion = minV.trim();
            }
          }
        } catch {
          // Non-fatal: gateway metadata is advisory for client checkout branching.
        }
      }
      tenantRegionMeta = {
        code: tenantRegionConfig.regionCode,
        name: tenantRegionConfig.regionDisplayName,
        default_currency: tenantRegionConfig.defaultCurrency,
        default_language: tenantRegionConfig.defaultLanguage,
        timezone: tenantRegionConfig.defaultTimezone,
        phone_country_code: tenantRegionConfig.phoneCountryCode,
        ...(tenantRegionConfig.supportedLanguages.length > 0
          ? { supported_languages: tenantRegionConfig.supportedLanguages }
          : {}),
        ...(tenantRegionConfig.regionId ? { region_id: tenantRegionConfig.regionId } : {}),
        ...(gatewayName ? { payment_gateway: gatewayName } : {}),
        ...(gatewayNativeMinVersion
          ? { gateway_native_min_version: gatewayNativeMinVersion }
          : {}),
      };
      regionSettingsPublic = pickPublicRegionSettings(tenantRegionConfig.regionSettings);
      const envPublic =
        process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY?.trim() ||
        process.env.PAYSTACK_PUBLIC_KEY?.trim() ||
        "";
      if (envPublic && !regionSettingsPublic?.paystack_public_key) {
        regionSettingsPublic = {
          ...(regionSettingsPublic ?? {}),
          paystack_public_key: envPublic,
        };
      }
      if (gatewayName === "stripe" && tenantRegionConfig.regionId) {
        try {
          const { getStripePublishableKey } = await import("@/lib/payments/stripe-server");
          const stripePk = await getStripePublishableKey({
            tenantId,
            regionId: tenantRegionConfig.regionId,
          });
          if (stripePk && !regionSettingsPublic?.stripe_publishable_key) {
            regionSettingsPublic = {
              ...(regionSettingsPublic ?? {}),
              stripe_publishable_key: stripePk,
            };
          }
        } catch {
          // Non-fatal: clients fall back to hosted Checkout redirect.
        }
      }
    }
  }

  type FlagRow = {
    feature_key: string;
    enabled: boolean;
    rollout_percent?: number | null;
    platforms_allowed?: string[] | null;
    roles_allowed?: string[] | null;
    min_app_version?: string | null;
    environments_allowed?: string[] | null;
  };

  let mergedFlagRows = (featureFlagsRes.data ?? []) as FlagRow[];
  if (tenantId && !featureFlagsRes.error) {
    const { data: tenantFlagRows, error: tenantFlagErr } = await supabase
      .from("feature_flags")
      .select(
        "feature_key, enabled, rollout_percent, platforms_allowed, roles_allowed, min_app_version, environments_allowed"
      )
      .eq("tenant_id", tenantId);
    if (!tenantFlagErr && tenantFlagRows?.length) {
      mergedFlagRows = mergeGlobalAndTenantFeatureFlags(mergedFlagRows, tenantFlagRows as FlagRow[]);
    }
  }

  const rawFlags = mergedFlagRows;
  const flags = resolveFlagsForUser({
    flags: rawFlags,
    userId,
    role,
    platform,
    appVersion,
    environment,
  });

  const onDemandRow = onDemandRes.data as Record<string, any> | null;
  const on_demand: SafeOnDemandModuleConfig = onDemandRow
    ? {
        enabled: Boolean(onDemandRow.enabled),
        ringtone_asset_path: (onDemandRow.ringtone_asset_path as string) ?? null,
        ring_duration_seconds: Number(onDemandRow.ring_duration_seconds ?? 20),
        ring_repeat: Boolean(onDemandRow.ring_repeat ?? true),
        normal_booking_ringtone_asset_path:
          String(onDemandRow.normal_booking_ringtone_asset_path ?? "").trim() || null,
        normal_booking_ring_duration_seconds: Number(
          onDemandRow.normal_booking_ring_duration_seconds ?? 20,
        ),
        normal_booking_ring_repeat: Boolean(onDemandRow.normal_booking_ring_repeat ?? true),
        waiting_screen_timeout_seconds: Number(onDemandRow.waiting_screen_timeout_seconds ?? 45),
        provider_accept_window_seconds: Number(onDemandRow.provider_accept_window_seconds ?? 30),
        ui_copy: (typeof onDemandRow.ui_copy === "object" && onDemandRow.ui_copy !== null ? onDemandRow.ui_copy : {}) as Record<string, any>,
      }
    : DEFAULT_ON_DEMAND;

  const aiRow = aiModuleRes.data as Record<string, any> | null;
  const ai: SafeAiModuleConfig = aiRow
    ? {
        enabled: Boolean(aiRow.enabled),
        sampling_rate: Number(aiRow.sampling_rate ?? 0),
        cache_ttl_seconds: Number(aiRow.cache_ttl_seconds ?? 86400),
        default_model_tier: String(aiRow.default_model_tier ?? "cheap"),
        max_tokens: Number(aiRow.max_tokens ?? 600),
        temperature: Number(aiRow.temperature ?? 0.3),
        daily_budget_credits: Number(aiRow.daily_budget_credits ?? 0),
        per_provider_calls_per_day: Number(aiRow.per_provider_calls_per_day ?? 0),
        per_user_calls_per_day: Number(aiRow.per_user_calls_per_day ?? 0),
      }
    : DEFAULT_AI_MODULE;

  const adsRow = adsRes.data as Record<string, any> | null;
  const ads: SafeAdsModuleConfig = adsRow
    ? {
        enabled: Boolean(adsRow.enabled),
        model: (adsRow.model as string) ?? null,
        disclosure_label: (adsRow.disclosure_label as string) ?? null,
        max_sponsored_slots: (adsRow.max_sponsored_slots as number) ?? null,
      }
    : { enabled: false };

  const rankingRow = rankingRes.data as Record<string, any> | null;
  const ranking: SafeRankingModuleConfig = rankingRow
    ? {
        enabled: Boolean(rankingRow.enabled),
        weights: (typeof rankingRow.weights === "object" && rankingRow.weights !== null ? rankingRow.weights : {}) as Record<string, any>,
      }
    : { enabled: false, weights: {} };

  const distanceRow = distanceRes.data as Record<string, any> | null;
  const distance: SafeDistanceModuleConfig = distanceRow
    ? {
        enabled: Boolean(distanceRow.enabled),
        default_radius_km: (distanceRow.default_radius_km as number) ?? null,
        max_radius_km: (distanceRow.max_radius_km as number) ?? null,
        step_km: (distanceRow.step_km as number) ?? null,
      }
    : { enabled: false };

  // @deprecated Sumsub removed. Always disabled; retained for legacy clients.
  void sumsubRes;
  const sumsub: SafeSumsubModuleConfig = { enabled: false, level_name: null };

  const auraRow = auraRes.data as Record<string, any> | null;
  const aura: SafeAuraModuleConfig = auraRow ? { enabled: Boolean(auraRow.enabled) } : { enabled: false };

  const safetyRow = safetyRes.data as Record<string, any> | null;
  const safety: SafeSafetyModuleConfig = safetyRow
    ? {
        enabled: Boolean(safetyRow.enabled),
        check_in_enabled: Boolean(safetyRow.check_in_enabled ?? true),
        escalation_enabled: Boolean(safetyRow.escalation_enabled ?? true),
        cooldown_seconds: Number(safetyRow.cooldown_seconds ?? 300),
        ui_copy: (typeof safetyRow.ui_copy === "object" && safetyRow.ui_copy !== null ? safetyRow.ui_copy : {}) as Record<string, any>,
      }
    : { enabled: false, check_in_enabled: true, escalation_enabled: true, cooldown_seconds: 300, ui_copy: {} };

  const auth = await resolvePublicAuthPolicyForTenant(tenantId);

  // Verification policy — tenant-aware; uses the same flags already fetched/merged above.
  // We call the resolver (which re-fetches flags) to avoid duplicating the derivation logic.
  // The bundle result is advisory; per-request API responses are authoritative.
  const verificationPolicyBundle = await resolveVerificationPolicy(tenantId ?? null, environment);
  const ageAssurancePolicy = await resolveAgeAssurancePolicy(tenantId ?? null);
  const content_safety: SafeContentSafetyPolicy = {
    social_min_age: ageAssurancePolicy.socialMinAge,
    social_age_gate_mode: ageAssurancePolicy.socialAgeGateMode,
    controls_enabled: true,
  };
  const verification: SafeVerificationPolicy = {
    mode: verificationPolicyBundle.mode,
    didit_enabled:          verificationPolicyBundle.diditEnabled,
    sumsub_enabled:         verificationPolicyBundle.sumsubEnabled,  // always false; kept for legacy clients
    manual_enabled:         verificationPolicyBundle.manualEnabled,
    required_for_providers: verificationPolicyBundle.requiredForProviders,
    required_for_payouts:   verificationPolicyBundle.requiredForPayouts,
    required_for_customers: verificationPolicyBundle.requiredForCustomers,
    cross_validate:         verificationPolicyBundle.crossValidate,
    min_age:                verificationPolicyBundle.minAge,
    kyb_enabled:            verificationPolicyBundle.kybEnabled,
    kyb_required_for_business: verificationPolicyBundle.kybRequiredForBusiness,
  };

  const agentModuleRes = await supabase
    .from("agent_module_config")
    .select("master_enabled, shadow_mode")
    .eq("environment", environment)
    .maybeSingle();
  const agents: SafeAgentModuleConfig = agentModuleRes.data
    ? {
        enabled: Boolean(agentModuleRes.data.master_enabled),
        shadow_mode: agentModuleRes.data.shadow_mode !== false,
      }
    : DEFAULT_AGENT_MODULE;

  let support_assistant: SafeSupportAssistantModuleConfig = { active: false };
  try {
    const op = await loadAgentOperationalState(SUPPORT_ASSISTANT_AGENT_KEY);
    support_assistant = { active: op.state === "active" };
  } catch {
    support_assistant = { active: false };
  }

  const flagsWithCalV2: Record<string, ResolvedFlag> = {
    ...flags,
    // V2 is the new standard. Default to true. Can still be disabled per-tenant if an emergency rollback is needed.
    ...(!flags.calendar_v2
      ? {
          calendar_v2: {
            enabled: true,
            rollout_percent: 100,
            platforms_allowed: ["provider"],
            roles_allowed: null,
            min_app_version: null,
            environments_allowed: null,
          },
        }
      : {}),
  };

  return {
    meta: {
      env: environment,
      platform,
      version: appVersion ?? null,
      fetched_at,
      ...(flagsUnavailable ? { flags_unavailable: true as const } : {}),
      ...(tenantId
        ? {
            tenant_id: tenantId,
            ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
            ...(tenantSettingsOverlay ? { tenant_settings_overlay: tenantSettingsOverlay } : {}),
            ...(tenantRegionMeta ? { tenant_region: tenantRegionMeta } : {}),
            ...(regionSettingsPublic ? { region_settings_public: regionSettingsPublic } : {}),
          }
        : {}),
    },
    amplitude,
    third_party,
    branding,
    auth,
    captcha: publicCaptchaConfig(),
    flags: flagsWithCalV2,
    modules: {
      on_demand,
      ai,
      ads,
      ranking,
      distance,
      sumsub,  // kept for legacy clients; use identity_verification going forward
      identity_verification: {
        enabled: verificationPolicyBundle.diditEnabled,
        provider: verificationPolicyBundle.diditEnabled ? "didit" as const : "none" as const,
      },
      aura,
      safety,
      agents,
      support_assistant,
    },
    verification,
    content_safety,
  };
}
