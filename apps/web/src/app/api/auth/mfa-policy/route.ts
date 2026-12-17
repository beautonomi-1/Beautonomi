import { NextResponse } from "next/server";
import { loadPlatformSecuritySettings } from "@/lib/security/platform-security-settings";

/**
 * GET /api/auth/mfa-policy
 * Public: whether platform security policy expects 2FA for admins.
 * Returns only non-sensitive booleans (not IP allowlist or rate limits).
 */
export async function GET() {
  try {
    const { settings } = await loadPlatformSecuritySettings();
    const tf = settings.two_factor;

    return NextResponse.json({
      data: {
        two_factor_enabled: tf.enabled,
        two_factor_required_for_admins: tf.required_for_admins,
        two_factor_required_roles: tf.required_roles,
      },
    });
  } catch {
    return NextResponse.json({
      data: {
        two_factor_enabled: false,
        two_factor_required_for_admins: false,
      },
    });
  }
}