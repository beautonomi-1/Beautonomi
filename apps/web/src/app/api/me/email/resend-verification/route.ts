import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, successResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { isMailableEmail } from "@beautonomi/utils";

/**
 * POST /api/me/email/resend-verification
 *
 * Re-sends the "Confirm signup" email for the signed-in user's unconfirmed address.
 * Supabase Auth captcha applies to `/resend`; signed-in users already passed it at sign-in,
 * so the email is sent with the service-role client (GoTrue skips captcha for admin credentials).
 *
 * Body (optional): `{ redirect_to?: string }` — GoTrue still enforces its Redirect URL allow-list.
 */
export async function POST(request: NextRequest) {
  try {
    await requireRoleInApi(["customer", "provider_owner", "provider_staff", "superadmin"], request);
    const supabase = await getSupabaseServer(request);
    const {
      data: { user: authUser },
      error: authError,
    } = await supabase.auth.getUser();
    if (authError || !authUser) {
      return errorResponse("Not authenticated", "AUTH_ERROR", 401);
    }

    const email = authUser.email?.trim().toLowerCase() ?? "";
    if (!email || !isMailableEmail(email)) {
      return errorResponse("There's no email address on this account to verify.", "EMAIL_NOT_MAILABLE", 400);
    }
    if (authUser.email_confirmed_at) {
      return successResponse({ sent: false, already_verified: true });
    }

    const body = (await request.json().catch(() => ({}))) as { redirect_to?: unknown };
    const redirectTo =
      typeof body.redirect_to === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(body.redirect_to.trim())
        ? body.redirect_to.trim()
        : undefined;

    const { error } = await getSupabaseAdmin().auth.resend({
      type: "signup",
      email,
      ...(redirectTo ? { options: { emailRedirectTo: redirectTo } } : {}),
    });
    if (error) {
      const status = (error as { status?: number }).status === 429 ? 429 : 400;
      return errorResponse(error.message, status === 429 ? "RATE_LIMITED" : "RESEND_FAILED", status);
    }
    return successResponse({ sent: true });
  } catch (error) {
    return handleApiError(error, "Failed to resend verification email");
  }
}
