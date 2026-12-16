import { addMoney, computeGrowthPercent, multiplyMoney } from "@beautonomi/utils";
import { NextRequest } from "next/server";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { requireProviderReportsAccess } from "@/lib/reports/require-provider-reports-access";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { subDays } from "date-fns";
import {
  getProviderNetAfterRefundsDetailed,
  getPreviousPeriodNetAfterRefunds,
} from "@/lib/reports/revenue-helpers";
import { MAX_BOOKINGS_FOR_REPORT, MAX_REPORT_DAYS } from "@/lib/reports/constants";
import { bookingLineShares, averageOfLedgerNets } from "@/lib/reports/staff-ledger-revenue";
import { RECOGNIZED_REVENUE_TYPES } from "@/lib/reports/provider-revenue-semantics";
import { getProviderReportContext, reportDateRangeFromParams, reportDateKey } from "@/lib/reports/provider-report-utils";
import { emptyRecordedTakings, getRecordedTakingsForRange } from "@/lib/reports/recorded-takings";
import { dashboardBookingLocationOrFilter } from "@/lib/server/provider/dashboard-booking-location-filter";

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  try {
    // Require provider_owner or provider_staff role
    const permissionCheck = await requireProviderReportsAccess(request, { reportType: "sales" });
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabaseAdmin = getSupabaseAdmin();

    const providerId = await getProviderIdForUser(user.id, supabaseAdmin);

    if (!providerId) return notFoundResponse("Provider not found");
    const reportContext = await getProviderReportContext(supabaseAdmin, providerId);


    // Get date range from query params
    const searchParams = request.nextUrl.searchParams;
    const locationId = searchParams.get("location_id");
    const { fromDate, toDate } = reportDateRangeFromParams(searchParams, reportContext.timezone, {
      defaultDays: 30,
      maxDays: MAX_REPORT_DAYS,
    });

    // Get bookings in date range (simplified query to avoid nested join issues)
    let bookingsQuery = supabaseAdmin
      .from("bookings")
      .select(
        `
        id,
        scheduled_at,
        status,
        location_id,
        booking_services (
          id,
          price,
          offering_id,
          staff_id,
          offerings:offering_id (
            title
          )
        )
      `
      )
      .eq("provider_id", providerId)
      .gte("scheduled_at", fromDate.toISOString())
      .lte("scheduled_at", toDate.toISOString());
    
    // Filter by location if provided
    if (locationId) {
      bookingsQuery = bookingsQuery.or(dashboardBookingLocationOrFilter(locationId));
    }
    
    let exactCountQuery = supabaseAdmin
      .from("bookings")
      .select("id", { count: "exact", head: true })
      .eq("provider_id", providerId)
      .gte("scheduled_at", fromDate.toISOString())
      .lte("scheduled_at", toDate.toISOString());
    if (locationId) {
      exactCountQuery = exactCountQuery.or(dashboardBookingLocationOrFilter(locationId));
    }

    const netOpts = { timezone: reportContext.timezone };

    const periodDays = Math.ceil(
      (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24),
    );
    const prevFromDate = subDays(fromDate, periodDays);
    const prevToDate = fromDate;

    let prevBookingsCountQuery = supabaseAdmin
      .from("bookings")
      .select("id", { count: "exact", head: true })
      .eq("provider_id", providerId)
      .gte("scheduled_at", prevFromDate.toISOString())
      .lte("scheduled_at", prevToDate.toISOString());

    if (locationId) {
      prevBookingsCountQuery = prevBookingsCountQuery.or(dashboardBookingLocationOrFilter(locationId));
    }

    const [
      { data: bookings, error: bookingsError },
      { count: exactBookingCount },
      ledgerDetailed,
      recorded,
      prevRevenue,
      { count: prevBookingsCountRaw },
    ] = await Promise.all([
      bookingsQuery.order("scheduled_at", { ascending: false }).limit(MAX_BOOKINGS_FOR_REPORT),
      exactCountQuery,
      getProviderNetAfterRefundsDetailed(
        supabaseAdmin,
        providerId,
        fromDate,
        toDate,
        locationId || undefined,
        netOpts,
      ),
      getRecordedTakingsForRange(supabaseAdmin, {
        providerId,
        rangeStartIso: fromDate.toISOString(),
        rangeEndIso: toDate.toISOString(),
        locationId: locationId || undefined,
      }).catch((recordedError) => {
        console.warn("sales-summary recorded takings:", recordedError);
        return emptyRecordedTakings();
      }),
      getPreviousPeriodNetAfterRefunds(
        supabaseAdmin,
        providerId,
        fromDate,
        toDate,
        locationId || undefined,
      ),
      prevBookingsCountQuery,
    ]);

    if (bookingsError) {
      console.error("Error fetching bookings:", bookingsError);
      return handleApiError(bookingsError, "Failed to fetch bookings for sales summary");
    }

    const {
      totalRevenue,
      revenueByBooking,
      revenueByProductOrder,
      revenueByDate,
    } = ledgerDetailed;
    const staffIds = new Set<string>();
    bookings?.forEach((booking: { booking_services?: Array<{ staff_id?: string }> }) => {
      booking.booking_services?.forEach((service: { staff_id?: string }) => {
        if (service.staff_id) {
          staffIds.add(service.staff_id);
        }
      });
    });

    const staffMap = new Map<string, string>();
    if (staffIds.size > 0) {
      const { data: staffMembers, error: staffError } = await supabaseAdmin
        .from("provider_staff")
        .select("id, user_id, users(full_name)")
        .in("id", Array.from(staffIds));

      if (staffError) {
        console.warn("Error fetching staff information:", staffError);
        // Continue without staff names - will default to "Unassigned"
      } else {
        staffMembers?.forEach((staff: { id: string; users?: Array<{ full_name?: string }> | { full_name?: string } }) => {
          const staffName = (Array.isArray(staff.users) ? staff.users[0]?.full_name : staff.users?.full_name) || "Unassigned";
          staffMap.set(staff.id, staffName);
        });
      }
    }

    let appointmentLedgerRevenue = 0;
    revenueByBooking.forEach((v) => {
      appointmentLedgerRevenue = addMoney(appointmentLedgerRevenue, v);
    });
    let retailLedgerRevenue = 0;
    revenueByProductOrder.forEach((v) => {
      retailLedgerRevenue = addMoney(retailLedgerRevenue, v);
    });

    const sampleBookings = bookings?.length || 0;
    const totalBookings = exactBookingCount ?? sampleBookings;
    const bookingsSampleTruncated = totalBookings > sampleBookings;
    const bookingsWithLedgerActivity = revenueByBooking.size;
    const retailOrderCount = revenueByProductOrder.size;
    /** Average net ledger amount per appointment that has a ledger row in range, including a refund. */
    const averageBookingValue = averageOfLedgerNets(revenueByBooking.values());

    const prevBookingsCount = prevBookingsCountRaw ?? 0;

    const revenueGrowth = computeGrowthPercent(totalRevenue, prevRevenue).percent ?? 0;
    const bookingsGrowth =
      prevBookingsCount > 0
        ? ((totalBookings - prevBookingsCount) / prevBookingsCount) * 100
        : 0;

    // Revenue by day (from finance_transactions)
    const revenueByDay = Array.from(revenueByDate.entries())
      .map(([date, revenue]) => {
        // Count bookings for this date
        const bookingsForDate = bookings?.filter(
          (b) => reportDateKey(new Date(b.scheduled_at), reportContext.timezone) === date
        ).length || 0;
        return { date, revenue, bookings: bookingsForDate };
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    // Revenue by service (use booking revenue from finance_transactions)
    const revenueByServiceMap = new Map<
      string,
      { revenue: number; bookingIds: Set<string> }
    >();
    // Safely process bookings - use finance_transactions revenue per booking
    (bookings || []).forEach((booking) => {
      const bookingRevenue = revenueByBooking.get(booking.id) || 0;
      if (!booking.booking_services || !Array.isArray(booking.booking_services)) {
        return;
      }
      const shares = bookingLineShares(bookingRevenue, booking.booking_services);
      booking.booking_services.forEach((service: { price?: number; offerings?: { title?: string } | Array<{ title?: string }>; staff_id?: string }, index: number) => {
        const serviceName = (Array.isArray(service.offerings) ? service.offerings[0]?.title : service.offerings?.title) || "Unknown Service";
        const serviceRevenue = shares[index] ?? 0;
        const existing = revenueByServiceMap.get(serviceName) || {
          revenue: 0,
          bookingIds: new Set<string>(),
        };
        existing.revenue = addMoney(existing.revenue, serviceRevenue);
        existing.bookingIds.add(booking.id);
        revenueByServiceMap.set(serviceName, existing);
      });
    });

    let revenueByService = Array.from(revenueByServiceMap.entries())
      .map(([serviceName, data]) => ({
        serviceName,
        revenue: data.revenue,
        bookings: data.bookingIds.size,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    if (retailLedgerRevenue > 0) {
      revenueByService = [
        ...revenueByService,
        {
          serviceName: "Retail & product orders (ledger)",
          revenue: retailLedgerRevenue,
          bookings: retailOrderCount,
        },
      ].sort((a, b) => b.revenue - a.revenue);
    }

    // Revenue by staff (use booking revenue from finance_transactions)
    const revenueByStaffMap = new Map<
      string,
      { revenue: number; bookingIds: Set<string> }
    >();
    // Safely process bookings for staff revenue
    (bookings || []).forEach((booking) => {
      const bookingRevenue = revenueByBooking.get(booking.id) || 0;
      if (!booking.booking_services || !Array.isArray(booking.booking_services)) {
        return;
      }
      const shares = bookingLineShares(bookingRevenue, booking.booking_services);
      booking.booking_services.forEach((service: { price?: number; staff_id?: string }, index: number) => {
        const staffName = service.staff_id 
          ? (staffMap.get(service.staff_id) || "Unassigned")
          : "Unassigned";
        const staffRevenue = shares[index] ?? 0;
        const existing = revenueByStaffMap.get(staffName) || {
          revenue: 0,
          bookingIds: new Set<string>(),
        };
        existing.revenue = addMoney(existing.revenue, staffRevenue);
        existing.bookingIds.add(booking.id);
        revenueByStaffMap.set(staffName, existing);
      });
    });

    const revenueByStaff = Array.from(revenueByStaffMap.entries())
      .map(([staffName, data]) => ({
        staffName,
        revenue: data.revenue,
        bookings: data.bookingIds.size,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    return successResponse({
      totalRevenue,
      appointmentLedgerRevenue,
      retailLedgerRevenue,
      retailOrderCount,
      totalBookings,
      bookingsSampleTruncated,
      bookingsWithLedgerActivity,
      averageBookingValue,
      revenueGrowth,
      bookingsGrowth,
      revenueByDay,
      revenueByService,
      revenueByStaff,
      ledgerTransactionTypes: [...RECOGNIZED_REVENUE_TYPES, "refund"],
      recordedTakings: {
        total: recorded.totalRecorded,
        byPaymentMethod: recorded.byPaymentMethod,
        bookingPaymentsTotal: recorded.bookingPaymentsTotal,
        walletTotal: recorded.walletTotal,
        retailAndLegacySalesTotal: recorded.salesTotal,
        tipsTotal: recorded.tipsTotal,
        cancellationFeesTotal: recorded.cancellationFeesTotal,
        bookingCount: recorded.bookingCount,
        salesCount: recorded.salesCount,
        locationAttribution: recorded.locationAttribution,
      },
      recordedTakingsBasisNote:
        "Recorded takings sum what was logged in-app: completed booking_payments (by payment date), wallet amounts on appointments scheduled in range, completed legacy sales and walk-in product orders (by sale/paid date), plus ledger tips and cancellation fees in range. This is cash-register style and can differ from ledger net when cash or terminal payments never settled through the platform.",
      basisNote:
        "Totals use finance_transactions net amounts (recognized when recorded). Includes provider earnings, travel fees, and tips for appointments; plus retail/product orders settled through the platform. Scheduled appointment counts use service dates (all statuses). Revenue-by-day uses ledger dates; per-day booking counts use appointment dates — they will not always match. Service/staff splits allocate each booking’s ledger net by line-item price share (variants use each line’s offering title). Compare recorded takings for salon-logged cash and terminal amounts." +
        (bookingsSampleTruncated
          ? ` Service/staff mix is computed from the newest ${MAX_BOOKINGS_FOR_REPORT.toLocaleString()} appointments in range; totalBookings uses the full count.`
          : ""),
    });
  } catch (error) {
    console.error("Error in sales summary report:", error);
    return handleApiError(error, "Failed to generate sales summary report");
  }
}
