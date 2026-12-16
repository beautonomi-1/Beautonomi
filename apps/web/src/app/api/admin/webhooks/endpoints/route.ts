import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { requireAdminSection, successResponse, handleApiError  } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_INTEGRATIONS_DEV } from "@/lib/admin-sections";
import crypto from "crypto";
import { assertSafeOutboundUrl } from "@/lib/http/safe-fetch";

export async function GET(request: NextRequest) {
  try {
    await requireAdminSection(ADMIN_SECTION_INTEGRATIONS_DEV, request);

    const supabase = await getSupabaseServer(request);
    const { data, error } = await supabase
      .from("webhook_endpoints")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) throw error;

    const safeData = (data || []).map((endpoint: Record<string, unknown>) => ({
      ...endpoint,
      secret: undefined,
    }));

    return successResponse({ endpoints: safeData });
  } catch (error: unknown) {
    return handleApiError(error, "Failed to fetch webhook endpoints");
  }
}

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireAdminSection(ADMIN_SECTION_INTEGRATIONS_DEV, request);

    const supabase = await getSupabaseServer(request);
    const body = await request.json();
    const {
      name,
      url,
      events,
      is_active,
      retry_count,
      timeout_seconds,
      headers,
    } = body;

    if (!name || !url) {
      return handleApiError(
        new Error("Name and URL are required"),
        "Name and URL are required",
        "VALIDATION_ERROR",
        400
      );
    }

    try {
      await assertSafeOutboundUrl(String(url));
    } catch {
      return handleApiError(
        new Error("Webhook URL must be a public https URL"),
        "Webhook URL must be a public https URL",
        "VALIDATION_ERROR",
        400
      );
    }

    // Generate webhook secret
    const secret = crypto.randomBytes(32).toString("hex");

    const { data, error } = await supabase
      .from("webhook_endpoints")
      .insert({
        name,
        url,
        secret,
        events: events || [],
        is_active: is_active !== false,
        retry_count: retry_count || 3,
        timeout_seconds: timeout_seconds || 30,
        headers: headers || {},
        created_by: user.id,
      })
      .select()
      .single();

    if (error) throw error;

    // Return the secret only once (for display)
    return successResponse({
      endpoint: {
        ...data,
        secret, // Only returned on creation
      },
    }, 201);
  } catch (error: unknown) {
    return handleApiError(error, "Failed to create webhook endpoint");
  }
}
