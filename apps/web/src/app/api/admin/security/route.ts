import { NextRequest } from "next/server";
import {
  requireAdminSection,
  requireSuperadmin,
  successResponse,
  errorResponse,
  handleApiError,
} from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_OPERATIONS } from "@/lib/admin-sections";
import { writeAuditLog, extractRequestMeta, computeChangedFields } from "@/lib/audit/audit";
import { isValidAllowlistEntry } from "@/lib/security/admin-ip-allowlist";
import {
  DEFAULT_ADMIN_SESSION_MAX_AGE_MINUTES,
  DEFAULT_MFA_REQUIRED_ADMIN_ROLES,
} from "@/lib/supabase/api-helpers";
import {
  loadPlatformSecuritySettings,
  persistPlatformSecuritySettings,
} from "@/lib/security/platform-security-settings";
import { slackNotifySecurityPolicyChanged } from "@/lib/integrations/slack/ops-triggers";

const DEFAULTS = {
  password_policy: {
    min_length: 8,
    require_uppercase: true,
    require_lowercase: true,
    require_numbers: true,
    require_special_chars: false,
    max_age_days: 90,
  },
  two_factor: {
    enabled: false,
    required_for_admins: true,
    required_roles: [...DEFAULT_MFA_REQUIRED_ADMIN_ROLES] as string[],
    enforce_all_from: null as string | null,
  },
  provider_protection: {
    step_up: "off" as const,
    device_verification: "off" as const,
    step_up_window_seconds: 600,
    trusted_device_days: 180,
    limited_trust_hours: 24,
    rollout_started_at: null as string | null,
  },
  admin_ip_allowlist: [] as string[],
  admin_session_max_age: DEFAULT_ADMIN_SESSION_MAX_AGE_MINUTES,
  rate_limiting: {
    enabled: true,
    max_attempts: 5,
    window_minutes: 15,
    lockout_minutes: 30,
  },
  data_retention: {
    enabled: false,
    retention_days: 365,
    auto_delete_inactive_accounts: false,
    inactive_threshold_days: 730,
  },
};

function mergeForGetResponse(
  settings: Awaited<ReturnType<typeof loadPlatformSecuritySettings>>["settings"],
) {
  return {
    password_policy: { ...DEFAULTS.password_policy, ...(settings.password_policy as object) },
    two_factor: { ...DEFAULTS.two_factor, ...settings.two_factor },
    provider_protection: {
      ...DEFAULTS.provider_protection,
      ...(settings.provider_protection as object),
    },
    rate_limiting: { ...DEFAULTS.rate_limiting, ...settings.rate_limiting },
    data_retention: { ...DEFAULTS.data_retention, ...(settings.data_retention as object) },
    admin_ip_allowlist: settings.admin_ip_allowlist,
    admin_session_max_age: settings.admin_session_max_age,
  };
}

/**
 * GET /api/admin/security
 * Returns security policy settings (operations section can view).
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdminSection(ADMIN_SECTION_OPERATIONS, request);
    const { settings } = await loadPlatformSecuritySettings();
    return successResponse(mergeForGetResponse(settings));
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * PATCH /api/admin/security
 * Updates platform security policy (superadmin only).
 */
export async function PATCH(req: NextRequest) {
  try {
    const { user } = await requireSuperadmin(req);
    const body = await req.json();

    if (body.admin_ip_allowlist !== undefined) {
      if (!Array.isArray(body.admin_ip_allowlist)) {
        return errorResponse("admin_ip_allowlist must be an array of IPs / CIDRs", "VALIDATION_ERROR", 400);
      }
      const entries = (body.admin_ip_allowlist as unknown[]).map((v) => String(v ?? "").trim()).filter(Boolean);
      const invalid = entries.filter((e) => !isValidAllowlistEntry(e));
      if (invalid.length > 0) {
        return errorResponse(`Invalid allowlist entries: ${invalid.join(", ")}`, "VALIDATION_ERROR", 400);
      }
      if (entries.length > 200) {
        return errorResponse("admin_ip_allowlist supports at most 200 entries", "VALIDATION_ERROR", 400);
      }
      const callerIp = extractRequestMeta(req).ip_address;
      if (entries.length > 0 && callerIp) {
        const { ipAllowed } = await import("@/lib/security/admin-ip-allowlist");
        if (!ipAllowed(callerIp, entries)) {
          return errorResponse(
            `Your current IP (${callerIp}) is not in the allowlist — add it before saving`,
            "SELF_LOCKOUT",
            400,
          );
        }
      }
      body.admin_ip_allowlist = entries;
    }
    if (body.admin_session_max_age !== undefined) {
      const n = Number(body.admin_session_max_age);
      if (!Number.isInteger(n) || n < 0 || n > 7 * 24 * 60) {
        return errorResponse(
          "admin_session_max_age must be whole minutes between 0 (disabled) and 10080",
          "VALIDATION_ERROR",
          400,
        );
      }
      body.admin_session_max_age = n;
    }
    if (body.two_factor?.required_roles !== undefined) {
      if (
        !Array.isArray(body.two_factor.required_roles) ||
        !(body.two_factor.required_roles as unknown[]).every((r) => typeof r === "string")
      ) {
        return errorResponse("two_factor.required_roles must be an array of role names", "VALIDATION_ERROR", 400);
      }
    }
    if (body.two_factor?.enforce_all_from !== undefined && body.two_factor.enforce_all_from !== null) {
      const d = String(body.two_factor.enforce_all_from).trim();
      if (d && Number.isNaN(Date.parse(d))) {
        return errorResponse("two_factor.enforce_all_from must be an ISO date or null", "VALIDATION_ERROR", 400);
      }
      body.two_factor.enforce_all_from = d || null;
    }
    if (body.provider_protection !== undefined) {
      const pp = body.provider_protection as Record<string, unknown>;
      for (const field of ["step_up", "device_verification"] as const) {
        if (pp[field] !== undefined && !["off", "monitor", "enforce"].includes(String(pp[field]))) {
          return errorResponse(
            `provider_protection.${field} must be off, monitor, or enforce`,
            "VALIDATION_ERROR",
            400,
          );
        }
      }
    }

    const { settings: currentLoaded } = await loadPlatformSecuritySettings({ bypassCache: true });
    const currentSecurity: Record<string, unknown> = {
      password_policy: currentLoaded.password_policy ?? DEFAULTS.password_policy,
      two_factor: currentLoaded.two_factor,
      provider_protection: currentLoaded.provider_protection ?? DEFAULTS.provider_protection,
      rate_limiting: currentLoaded.rate_limiting,
      data_retention: currentLoaded.data_retention ?? DEFAULTS.data_retention,
      admin_ip_allowlist: currentLoaded.admin_ip_allowlist,
      admin_session_max_age: currentLoaded.admin_session_max_age,
    };

    if (body.provider_protection !== undefined) {
      const pp = { ...(body.provider_protection as Record<string, unknown>) };
      const existingStamp = (currentSecurity.provider_protection as Record<string, unknown> | undefined)
        ?.rollout_started_at;
      const stamp =
        typeof existingStamp === "string" && existingStamp
          ? existingStamp
          : pp.device_verification && pp.device_verification !== "off"
            ? new Date().toISOString()
            : null;
      pp.rollout_started_at = stamp;
      body.provider_protection = pp;
    }

    const updatedSecurity = {
      ...currentSecurity,
      password_policy: body.password_policy ?? currentSecurity.password_policy,
      two_factor:
        body.two_factor !== undefined
          ? { ...(currentSecurity.two_factor as object), ...body.two_factor }
          : currentSecurity.two_factor,
      provider_protection:
        body.provider_protection !== undefined
          ? { ...(currentSecurity.provider_protection as object), ...body.provider_protection }
          : currentSecurity.provider_protection,
      rate_limiting:
        body.rate_limiting !== undefined
          ? { ...(currentSecurity.rate_limiting as object), ...body.rate_limiting }
          : currentSecurity.rate_limiting,
      data_retention: body.data_retention ?? currentSecurity.data_retention,
      admin_ip_allowlist: body.admin_ip_allowlist ?? currentSecurity.admin_ip_allowlist,
      admin_session_max_age: body.admin_session_max_age ?? currentSecurity.admin_session_max_age,
    };

    const entityId = await persistPlatformSecuritySettings(updatedSecurity, user.id);

    const reqMeta = extractRequestMeta(req);
    const changedFields = computeChangedFields(currentSecurity, updatedSecurity);
    await writeAuditLog({
      actor_user_id: user.id,
      actor_role: (user as { role?: string }).role ?? null,
      action: "security_settings_updated",
      entity_type: "platform_security_settings",
      entity_id: entityId,
      module: "operations",
      risk_level: "critical",
      retention_tier: "access",
      before_json: currentSecurity,
      after_json: updatedSecurity,
      changed_fields: changedFields,
      metadata: { updated_fields: Object.keys(body) },
      ip_address: reqMeta.ip_address,
      user_agent: reqMeta.user_agent,
    });

    const alertFields = ["two_factor", "admin_ip_allowlist", "admin_session_max_age"];
    if (alertFields.some((f) => changedFields.includes(f))) {
      void slackNotifySecurityPolicyChanged({
        actorUserId: user.id,
        actorRole: (user as { role?: string }).role ?? null,
        changedFields: changedFields.filter((f) => alertFields.includes(f)),
      }).catch((err) => {
        console.error("[slack] security policy changed notify error", err);
      });
    }

    return successResponse({ message: "Security settings updated" });
  } catch (error) {
    return handleApiError(error);
  }
}