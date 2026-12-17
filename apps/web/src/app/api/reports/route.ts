import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  successResponse,
  errorResponse,
  handleApiError,
  requireAuthInApi,
  getProviderIdForUser,
  userHasProviderAccessAdmin,
} from "@/lib/supabase/api-helpers";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { slackNotifyUserReportCreated } from "@/lib/integrations/slack/ops-triggers";
import {
  resolveSafetyReportSubject,
  type ResolvedSafetySubject,
} from "@/lib/safety/resolve-safety-report-subject";
import { buildUserReportInsert, USER_REPORT_TYPE_SAFETY_HUB } from "@/lib/safety/user-report-types";

/**
 * POST /api/reports
 * Create a user report: customer reports provider, provider reports customer,
 * or safety-hub user report (harassment / abuse).
 * Body: report_type, description, and either provider_id (for customer_reported_provider),
 * reported_user_id (for provider_reported_customer), or a safety-hub subject:
 * identity_source booking | conversation | name_only, plus reason_code.
 * Legacy safety reports may still send reported_user_id or reported_handle.
 */
export async function POST(request: NextRequest) {
  try {
    const { user } = await requireAuthInApi(request);
    const requestTenantId = await resolveTenantIdWithZaFallback(request);
    const body = await request.json();

    const reportType = body.report_type;
    const description =
      typeof body.description === "string" ? body.description.trim() : "";
    let bookingId =
      typeof body.booking_id === "string" && body.booking_id
        ? body.booking_id
        : null;

    if (!reportType || !description) {
      return errorResponse(
        "report_type and description are required",
        "VALIDATION_ERROR",
        400
      );
    }

    let reportedUserId: string | null = null;
    let customerReportProviderTenantId: string | null = null;
    let safetySubject: ResolvedSafetySubject | null = null;
    if (reportType === USER_REPORT_TYPE_SAFETY_HUB) {
      const supabaseLookup = await getSupabaseAdmin();
      const resolved = await resolveSafetyReportSubject(supabaseLookup, {
        reporterId: user.id,
        body: body as Record<string, unknown>,
        hasProviderAccess: (providerId) =>
          userHasProviderAccessAdmin(supabaseLookup, user.id, providerId),
      });
      if (resolved.ok === false) {
        const code =
          resolved.status === 403
            ? "FORBIDDEN"
            : resolved.status === 404
              ? "NOT_FOUND"
              : resolved.status === 500
                ? "INTERNAL_ERROR"
                : "VALIDATION_ERROR";
        return errorResponse(resolved.message, code, resolved.status);
      }
      safetySubject = resolved.value;
      reportedUserId = resolved.value.reportedUserId;
      if (resolved.value.bookingId) bookingId = resolved.value.bookingId;
    } else if (reportType === "customer_reported_provider") {
      const providerId =
        typeof body.provider_id === "string" ? body.provider_id.trim() : "";
      if (!providerId) {
        return errorResponse(
          "provider_id is required for customer_reported_provider",
          "VALIDATION_ERROR",
          400
        );
      }
      const supabaseProvider = await getSupabaseAdmin();
      const { data: prov } = await supabaseProvider
        .from("providers")
        .select("user_id, tenant_id")
        .eq("id", providerId)
        .single();
      if (!prov?.user_id) {
        return errorResponse("Provider not found", "NOT_FOUND", 404);
      }
      const providerTenantId =
        (prov as { tenant_id?: string | null }).tenant_id ?? null;
      if (!providerTenantId || providerTenantId !== requestTenantId) {
        return errorResponse("Provider not available in this market", "TENANT_MISMATCH", 404);
      }
      reportedUserId = prov.user_id;
      customerReportProviderTenantId =
        providerTenantId;
    } else {
      reportedUserId =
        typeof body.reported_user_id === "string"
          ? body.reported_user_id.trim()
          : "";
      if (!reportedUserId) {
        return errorResponse(
          "reported_user_id is required for provider_reported_customer",
          "VALIDATION_ERROR",
          400
        );
      }
    }

    if (
      reportType !== "customer_reported_provider" &&
      reportType !== "provider_reported_customer" &&
      reportType !== USER_REPORT_TYPE_SAFETY_HUB
    ) {
      return errorResponse(
        "report_type must be customer_reported_provider, provider_reported_customer, or safety_report_user",
        "VALIDATION_ERROR",
        400
      );
    }

    if (reportType === USER_REPORT_TYPE_SAFETY_HUB && description.length < 10) {
      return errorResponse(
        "Description must be at least 10 characters for safety reports",
        "VALIDATION_ERROR",
        400,
      );
    }

    if (description.length > 2000) {
      return errorResponse(
        "Description must be 2000 characters or fewer",
        "VALIDATION_ERROR",
        400
      );
    }

    if (reportedUserId === user.id) {
      return errorResponse("You cannot report yourself", "VALIDATION_ERROR", 400);
    }

    const supabase = await getSupabaseAdmin();

    let reportTenantId: string | null = safetySubject?.tenantId ?? null;
    let reporterProviderId: string | null = null;
    if (!reportTenantId && bookingId) {
      const { data: b } = await supabase
        .from("bookings")
        .select("tenant_id")
        .eq("id", bookingId)
        .maybeSingle();
      reportTenantId = (b as { tenant_id?: string } | null)?.tenant_id ?? null;
    } else if (!reportTenantId && reportType === "customer_reported_provider") {
      reportTenantId = customerReportProviderTenantId;
    } else if (!reportTenantId) {
      reporterProviderId = await getProviderIdForUser(user.id, undefined, { request });
      if (reporterProviderId) {
        const { data: p } = await supabase
          .from("providers")
          .select("tenant_id")
          .eq("id", reporterProviderId)
          .maybeSingle();
        reportTenantId = (p as { tenant_id?: string } | null)?.tenant_id ?? null;
        if (reportTenantId && reportTenantId !== requestTenantId) {
          return errorResponse("Provider not available in this market", "TENANT_MISMATCH", 404);
        }
      }
    }
    if (!reportTenantId) {
      reportTenantId = requestTenantId;
    }

    const { data: reporter } = await supabase
      .from("users")
      .select("id, role")
      .eq("id", user.id)
      .single();

    let reportedUser: { id: string; role?: string | null } | null = null;
    if (reportedUserId) {
      const { data } = await supabase
        .from("users")
        .select("id, role")
        .eq("id", reportedUserId)
        .single();
      reportedUser = data;
    }

    if (!reporter || (reportedUserId && !reportedUser)) {
      return errorResponse("User not found", "NOT_FOUND", 404);
    }

    if (reportType === "customer_reported_provider") {
      // Allow any authenticated user to report a provider (customer, partner, etc.)
      // No role restriction so reporting works regardless of user role.
    } else if (reportType === USER_REPORT_TYPE_SAFETY_HUB) {
      // Any authenticated customer or provider may file a safety-hub user report.
    } else {
      if (!reporterProviderId) {
        reporterProviderId = await getProviderIdForUser(user.id, undefined, { request });
      }
      if (!reporterProviderId) {
        return errorResponse(
          "Only providers can report customers",
          "FORBIDDEN",
          403
        );
      }
      if (reportedUser?.role !== "customer") {
        return errorResponse(
          "Reported user is not a customer",
          "VALIDATION_ERROR",
          400
        );
      }
    }

    const { data: row, error } = await supabase
      .from("user_reports")
      .insert(
        buildUserReportInsert({
          reporterId: user.id,
          reportedUserId,
          reportType,
          description,
          bookingId,
          tenantId: reportTenantId,
          safety: safetySubject
            ? {
                conversationId: safetySubject.conversationId,
                reasonCode: safetySubject.reasonCode,
                identitySource: safetySubject.identitySource,
                subjectName: safetySubject.subjectName,
                subjectDetail: safetySubject.subjectDetail,
              }
            : null,
        }),
      )
      .select("id, reporter_id, reported_user_id, report_type, description, status, created_at")
      .single();

    if (error) return handleApiError(error, "Failed to create report");
    if (!row) return errorResponse("Failed to create report", "INTERNAL_ERROR", 500);

    if (reportTenantId) {
      slackNotifyUserReportCreated({
        tenantId: reportTenantId,
        reportId: row.id,
        reportType: String(row.report_type),
        subjectLine:
          safetySubject?.identitySource === "name_only"
            ? `Unmatched person: ${safetySubject.subjectName ?? "unknown"}`
            : undefined,
      });
    }

    return successResponse(
      {
        id: row.id,
        report_type: row.report_type,
        status: row.status,
        created_at: row.created_at,
      },
      201
    );
  } catch (err) {
    return handleApiError(err, "Failed to create report");
  }
}
