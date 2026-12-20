import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { NextRequest } from "next/server";
import {
  getProviderIdForUser,
  handleApiError,
  notFoundResponse,
  requireRoleInApi,
  successResponse,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  getCalendarScopeForUser,
  filterBookingsByCalendarScope,
  visibleBookingIdsForStaff,
} from "@/lib/auth/calendar-scope";
import { fetchInIdChunks } from "@/lib/provider-ops/postgrest-unbounded";
import {
  enrichCloseOutRows,
  loadProviderLifecycleRow,
  summarizeCloseOutRows,
} from "@/lib/bookings/lifecycle-close-out";
import {
  dashboardBookingLocationOrFilter,
  normalizeDashboardLocationId,
} from "@/lib/server/provider/dashboard-booking-location-filter";
import {
  CLOSE_OUT_BOOKING_SELECT,
  mirrorOfferingAliasOnCloseOutRows,
} from "@/lib/bookings/close-out-booking-select";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContacts } from "@/lib/provider/redact-booking-customer-contact";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { roundCurrency } from "@beautonomi/utils";

const OPEN_STATUSES = ["confirmed", "checked_in", "waiting", "in_progress"];

export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(
      ["provider_owner", "provider_staff", "superadmin"],
      request,
    );
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const supabase = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const locationId = normalizeDashboardLocationId(
      request.nextUrl.searchParams.get("location_id"),
    );
    const lookbackIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { scope, staffId } = await getCalendarScopeForUser(user.id, request);

    const buildCloseOutQuery = (idSlice: string[] | null) => {
      let next = supabase
        .from("bookings")
        .select(CLOSE_OUT_BOOKING_SELECT)
        .eq("provider_id", providerId)
        .in("status", OPEN_STATUSES)
        .gte("scheduled_at", lookbackIso)
        .order("scheduled_at", { ascending: true })
        .order("id", { ascending: true });
      if (locationId) next = next.or(dashboardBookingLocationOrFilter(locationId));
      if (idSlice) next = next.in("id", idSlice);
      else next = next.limit(300);
      return next;
    };

    let data: unknown[] = [];
    if (scope === "own" && staffId) {
      const visibleIds = await visibleBookingIdsForStaff(supabase, providerId, staffId, {
        fromIso: lookbackIso,
      });
      data = visibleIds.length
        ? await fetchInIdChunks(visibleIds, (slice) => buildCloseOutQuery(slice), { throwOnError: true })
        : [];
      data.sort((a, b) => {
        const byTime =
          new Date(String((a as { scheduled_at?: string }).scheduled_at ?? 0)).getTime() -
          new Date(String((b as { scheduled_at?: string }).scheduled_at ?? 0)).getTime();
        if (byTime !== 0) return byTime;
        return String((a as { id?: string }).id ?? "").localeCompare(String((b as { id?: string }).id ?? ""));
      });
      data = data.slice(0, 300);
    } else {
      const result = await buildCloseOutQuery(null);
      if (result.error) {
        console.error("[close-out] query failed", {
          code: result.error.code,
          message: result.error.message,
        });
        throw result.error;
      }
      data = result.data ?? [];
    }
    const withOfferingAlias = mirrorOfferingAliasOnCloseOutRows(
      (data ?? []) as Parameters<typeof mirrorOfferingAliasOnCloseOutRows>[0],
    );
    const scopedRows = filterBookingsByCalendarScope(
      withOfferingAlias as Array<{
        booking_services?: Array<{ staff_id?: string | null }> | null;
      }>,
      scope,
      staffId,
    );

    const providerSettings = await loadProviderLifecycleRow(supabase, providerId);
    const rows = enrichCloseOutRows(scopedRows as never[], providerSettings);
    const summary = summarizeCloseOutRows(
      rows,
      (providerSettings as { timezone?: string | null } | null)?.timezone ?? undefined,
    );

    return successResponse({
      summary,
      bookings: redactBookingCustomerContacts(
        rows.map((row) => {
          const charges = (row as { additional_charges?: Array<{ amount?: number | null; status?: string | null }> | null })
            .additional_charges;
          const unpaidAdditionalCharges = (charges ?? [])
            .filter((c) => isChargeOutstanding(c?.status))
            .reduce((s, c) => s + Number(c?.amount ?? 0), 0);
          const balance_due = roundCurrency(
            computeBookingOutstandingDisplay({
              totalAmount: Number((row as { total_amount?: number | null }).total_amount ?? 0),
              totalPaid: Number((row as { total_paid?: number | null }).total_paid ?? 0),
              totalRefunded: Number((row as { total_refunded?: number | null }).total_refunded ?? 0),
              walletAmount: Number((row as { wallet_amount?: number | null }).wallet_amount ?? 0),
              giftCardAmount: Number((row as { gift_card_amount?: number | null }).gift_card_amount ?? 0),
              unpaidAdditionalCharges,
              paymentStatus: (row as { payment_status?: string | null }).payment_status,
            }),
          );
          return {
            ...row,
            suggestedAction: row.suggested_close_out_action,
            balance_due,
          };
        }),
        canViewClients,
      ),
    });
  } catch (error) {
    return handleApiError(error, "Failed to load close-out queue");
  }
}
