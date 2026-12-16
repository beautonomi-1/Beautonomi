/**
 * Canonical loader for platform security policy (`security` JSON blob).
 * Prefers `platform_security_settings` (service-role only); falls back to
 * `platform_settings.settings.security` until migration backfill is complete.
 */
import { ALL_ADMIN_ROLES } from "@beautonomi/admin-access";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

const DEFAULT_MFA_REQUIRED_ADMIN_ROLES: readonly string[] = ALL_ADMIN_ROLES;
const DEFAULT_ADMIN_SESSION_MAX_AGE_MINUTES = 720;

export type PlatformTwoFactorSettings = {
  enabled: boolean;
  required_for_admins: boolean;
  required_roles: string[];
  enforce_all_from: string | null;
};

export type PlatformRateLimitingSettings = {
  enabled: boolean;
  max_attempts: number;
  window_minutes: number;
  lockout_minutes: number;
};

export type PlatformSecuritySettings = {
  password_policy?: Record<string, unknown>;
  two_factor: PlatformTwoFactorSettings;
  provider_protection?: Record<string, unknown>;
  rate_limiting: PlatformRateLimitingSettings;
  data_retention?: Record<string, unknown>;
  admin_ip_allowlist: string[];
  admin_session_max_age: number;
};

const DEFAULT_RATE_LIMITING: PlatformRateLimitingSettings = {
  enabled: true,
  max_attempts: 5,
  window_minutes: 15,
  lockout_minutes: 30,
};

let settingsCache: { at: number; rowId: string | null; security: PlatformSecuritySettings } | null = null;
const SETTINGS_CACHE_MS = 5_000;

export function __resetPlatformSecuritySettingsCacheForTests(): void {
  settingsCache = null;
}

function parseTwoFactor(raw: Record<string, unknown> | undefined): PlatformTwoFactorSettings {
  const tf = raw ?? {};
  const requiredRoles = Array.isArray(tf.required_roles)
    ? (tf.required_roles as unknown[]).filter((r): r is string => typeof r === "string")
    : [...DEFAULT_MFA_REQUIRED_ADMIN_ROLES];
  const enforceAllFrom = typeof tf.enforce_all_from === "string" ? tf.enforce_all_from : null;
  return {
    enabled: tf.enabled === true,
    required_for_admins: tf.required_for_admins !== false,
    required_roles: requiredRoles,
    enforce_all_from: enforceAllFrom,
  };
}

function parseRateLimiting(raw: Record<string, unknown> | undefined): PlatformRateLimitingSettings {
  const rl = raw ?? {};
  const maxAttempts =
    typeof rl.max_attempts === "number" && Number.isFinite(rl.max_attempts) && rl.max_attempts > 0
      ? Math.floor(rl.max_attempts)
      : DEFAULT_RATE_LIMITING.max_attempts;
  const windowMinutes =
    typeof rl.window_minutes === "number" && Number.isFinite(rl.window_minutes) && rl.window_minutes > 0
      ? Math.floor(rl.window_minutes)
      : DEFAULT_RATE_LIMITING.window_minutes;
  const lockoutMinutes =
    typeof rl.lockout_minutes === "number" && Number.isFinite(rl.lockout_minutes) && rl.lockout_minutes > 0
      ? Math.floor(rl.lockout_minutes)
      : DEFAULT_RATE_LIMITING.lockout_minutes;
  return {
    enabled: rl.enabled !== false,
    max_attempts: maxAttempts,
    window_minutes: windowMinutes,
    lockout_minutes: lockoutMinutes,
  };
}

function mergeSecurityBlob(blob: Record<string, unknown> | null | undefined): PlatformSecuritySettings {
  const security = (blob ?? {}) as Record<string, unknown>;
  const rawMaxAge = security.admin_session_max_age;
  const maxAge =
    typeof rawMaxAge === "number" && Number.isFinite(rawMaxAge) && rawMaxAge >= 0
      ? Math.floor(rawMaxAge)
      : DEFAULT_ADMIN_SESSION_MAX_AGE_MINUTES;
  const allowlist = Array.isArray(security.admin_ip_allowlist)
    ? (security.admin_ip_allowlist as unknown[]).filter((v): v is string => typeof v === "string")
    : [];

  return {
    password_policy: (security.password_policy as Record<string, unknown> | undefined) ?? undefined,
    two_factor: parseTwoFactor(security.two_factor as Record<string, unknown> | undefined),
    provider_protection: (security.provider_protection as Record<string, unknown> | undefined) ?? undefined,
    rate_limiting: parseRateLimiting(security.rate_limiting as Record<string, unknown> | undefined),
    data_retention: (security.data_retention as Record<string, unknown> | undefined) ?? undefined,
    admin_ip_allowlist: allowlist,
    admin_session_max_age: maxAge,
  };
}

async function loadFromPrivateTable(): Promise<{ id: string; security: Record<string, unknown> } | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("platform_security_settings")
    .select("id, security")
    .is("tenant_id", null)
    .limit(1)
    .maybeSingle();

  if (error) {
    const code = (error as { code?: string }).code;
    if (code === "42P01" || code === "PGRST205") return null;
    console.error("[platform-security-settings] private table read failed", error);
    return null;
  }
  if (!data) return null;
  const row = data as { id: string; security?: Record<string, unknown> };
  return { id: row.id, security: row.security ?? {} };
}

async function loadFromPlatformSettings(): Promise<Record<string, unknown> | null> {
  const supabase = getSupabaseAdmin();
  const { data: row } = await supabase
    .from("platform_settings")
    .select("settings")
    .eq("is_active", true)
    .is("tenant_id", null)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const settings = (row as { settings?: Record<string, unknown> } | null)?.settings ?? {};
  const security = settings.security;
  if (!security || typeof security !== "object") return null;
  return security as Record<string, unknown>;
}

/**
 * Returns merged security settings and optional private-table row id (for PATCH writes).
 */
export async function loadPlatformSecuritySettings(opts?: {
  bypassCache?: boolean;
}): Promise<{ settings: PlatformSecuritySettings; privateRowId: string | null }> {
  const now = Date.now();
  if (!opts?.bypassCache && settingsCache && now - settingsCache.at < SETTINGS_CACHE_MS) {
    return { settings: settingsCache.security, privateRowId: settingsCache.rowId };
  }

  const privateRow = await loadFromPrivateTable();
  let blob: Record<string, unknown> | null = privateRow?.security ?? null;
  if (!blob || Object.keys(blob).length === 0) {
    blob = await loadFromPlatformSettings();
  }

  const settings = mergeSecurityBlob(blob);
  settingsCache = {
    at: now,
    rowId: privateRow?.id ?? null,
    security: settings,
  };
  return { settings, privateRowId: privateRow?.id ?? null };
}

export async function persistPlatformSecuritySettings(
  security: Record<string, unknown>,
  actorUserId: string,
): Promise<string> {
  const supabase = getSupabaseAdmin();
  __resetPlatformSecuritySettingsCacheForTests();

  const existing = await loadFromPrivateTable();
  const now = new Date().toISOString();

  if (existing?.id) {
    const { error } = await supabase
      .from("platform_security_settings")
      .update({
        security,
        updated_at: now,
        updated_by: actorUserId,
      })
      .eq("id", existing.id);
    if (error) throw error;
    return existing.id;
  }

  const { data: inserted, error: insertError } = await supabase
    .from("platform_security_settings")
    .insert({
      tenant_id: null,
      security,
      updated_at: now,
      updated_by: actorUserId,
    })
    .select("id")
    .single();

  if (insertError || !inserted) {
    const code = (insertError as { code?: string } | null)?.code;
    if (code === "42P01" || code === "PGRST205") {
      return persistSecurityOnPlatformSettings(security);
    }
    throw insertError ?? new Error("Failed to create platform_security_settings row");
  }
  return (inserted as { id: string }).id;
}

/** Used only before migration 10121 is applied, so the Security page still saves. */
async function persistSecurityOnPlatformSettings(security: Record<string, unknown>): Promise<string> {
  const supabase = getSupabaseAdmin();
  const { data: row, error: readError } = await supabase
    .from("platform_settings")
    .select("id, settings")
    .eq("is_active", true)
    .is("tenant_id", null)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (readError) throw readError;
  if (!row) throw new Error("No active global platform_settings row to store security policy");
  const id = (row as { id: string }).id;
  const settings = ((row as { settings?: Record<string, unknown> }).settings ?? {}) as Record<string, unknown>;
  const { error } = await supabase
    .from("platform_settings")
    .update({
      settings: { ...settings, security },
      updated_at: new Date().toISOString(),
    })
    .eq("id", id);
  if (error) throw error;
  return id;
}