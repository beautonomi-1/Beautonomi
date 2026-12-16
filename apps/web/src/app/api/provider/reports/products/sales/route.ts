import { subtractMoney, multiplyMoney, addMoney } from "@beautonomi/utils";
import { saleLineKeptAmounts } from "@/lib/payroll/commission-calculator";
import { NextRequest } from "next/server";
import {
  requireRoleInApi,
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
} from "@/lib/supabase/api-helpers";
import { requireProviderReportsAccess } from "@/lib/reports/require-provider-reports-access";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { computeOrderSourceBreakdown } from "@/lib/reports/booking-channel-breakdown";
import { MAX_REPORT_DAYS } from "@/lib/reports/constants";
import {
  filterProductOrdersForLocation,
  getProviderReportContext,
  reportDateRangeFromParams,
  type LocationLinkedProductOrderRow,
} from "@/lib/reports/provider-report-utils";
import { dashboardBookingLocationOrFilter } from "@/lib/server/provider/dashboard-booking-location-filter";

/** Full row from product_orders select — passed through location filter without stripping nested items */
type ProductOrderSalesRow = LocationLinkedProductOrderRow & {
  order_source?: string | null;
  product_order_items?: unknown;
};

type AggRow = {
  productId: string;
  productName: string;
  quantitySold: number;
  revenue: number;
  cost: number;
  profit: number;
  prices: number[];
};

/** A stored line total of 0 is free. Unit price times quantity is used only when no total was stored. */
function lineCharge(totalPrice: unknown, unitPrice: number, quantity: number): number {
  if (totalPrice != null && totalPrice !== "") {
    const n = Number(totalPrice);
    if (Number.isFinite(n)) return n;
  }
  return multiplyMoney(unitPrice, quantity);
}

/**
 * GET /api/provider/reports/products/sales
 *
 * Retail product line revenue from:
 * - **booking_products** on appointments in range (`bookings.scheduled_at`), statuses that reflect real visits.
 * - **paid product_orders** (non–appointment-mirror) in range (`product_orders.created_at`).
 *
 * Cost/profit use `products.supply_price × quantity` when supply_price is set.
 */
export async function GET(request: NextRequest) {
  try {
    const permissionCheck = await requireProviderReportsAccess(request, { reportType: "products" });
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabaseAdmin = getSupabaseAdmin();

    const providerId = await getProviderIdForUser(user.id, supabaseAdmin);

    if (!providerId) return notFoundResponse("Provider not found");

    const searchParams = request.nextUrl.searchParams;
    const reportContext = await getProviderReportContext(supabaseAdmin, providerId);
    const { fromDate, toDate, fromYmd, toYmd } = reportDateRangeFromParams(searchParams, reportContext.timezone, {
      defaultDays: 30,
      maxDays: MAX_REPORT_DAYS,
    });
    const locationId = searchParams.get("location_id") || undefined;

    let bookingsQuery = supabaseAdmin
      .from("bookings")
      .select(`
          id,
          booking_products (
            id,
            product_id,
            quantity,
            unit_price,
            total_price,
            products (
              id,
              name,
              category,
              supply_price
            )
          )
        `)
      .eq("provider_id", providerId)
      .in("status", ["completed", "confirmed", "in_progress", "checked_in"])
      .gte("scheduled_at", fromDate.toISOString())
      .lte("scheduled_at", toDate.toISOString());

    if (locationId) {
      bookingsQuery = bookingsQuery.or(dashboardBookingLocationOrFilter(locationId));
    }

    let salesQuery = supabaseAdmin
      .from("product_orders")
      .select(`
          id,
          fulfillment_type,
          collection_location_id,
          order_source,
          subtotal,
          discount_amount,
          total_amount,
          refunded_amount,
          product_order_items (
            id,
            product_id,
            product_name,
            quantity,
            unit_price,
            total_price,
            products (
              id,
              name,
              category,
              supply_price
            )
          )
        `)
      .eq("provider_id", providerId)
      .in("payment_status", ["paid", "partially_refunded", "refunded"])
      .or("order_source.is.null,order_source.neq.appointment")
      .gte("created_at", fromDate.toISOString())
      .lte("created_at", toDate.toISOString());

    const [bookingsResult, salesResult] = await Promise.all([bookingsQuery, salesQuery]);

    const { data: bookings, error: bookingsError } = bookingsResult;
    const { data: salesRaw, error: salesError } = salesResult;

    if (bookingsError && !bookingsError.message.includes("booking_products")) {
      console.error("Error fetching bookings:", bookingsError);
    }
    if (salesError && !salesError.message.includes("sale_items")) {
      console.error("Error fetching sales:", salesError);
    }

    const sales = await filterProductOrdersForLocation<ProductOrderSalesRow>(
      supabaseAdmin,
      providerId,
      (salesRaw || []) as ProductOrderSalesRow[],
      locationId,
    );

    const productSalesMap = new Map<string, AggRow>();
    const categoryMap = new Map<string, { quantitySold: number; revenue: number; cost: number; profit: number }>();

    let unitsFromBookings = 0;
    let revenueFromBookings = 0;
    let costFromBookings = 0;

    let unitsFromOrders = 0;
    let revenueFromOrders = 0;
    let costFromOrders = 0;
    const retailChannelOrders: { order_source?: string | null; units: number; revenue: number }[] = [];

    const pushBookingLine = (bp: any) => {
      const productId = bp.product_id;
      const productName = bp.products?.name || "Unknown Product";
      const category = bp.products?.category || "Uncategorized";
      const quantity = Number(bp.quantity || 0);
      const unitPrice = Number(bp.unit_price || 0);
      const revenue = lineCharge(bp.total_price, unitPrice, quantity);
      const supplyPrice = Number(bp.products?.supply_price || 0);
      const cost = multiplyMoney(supplyPrice, quantity);
      const profit = subtractMoney(revenue, cost);

      unitsFromBookings += quantity;
      revenueFromBookings = addMoney(revenueFromBookings, revenue);
      costFromBookings = addMoney(costFromBookings, cost);

      const existing = productSalesMap.get(productId) || {
        productId,
        productName,
        quantitySold: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
        prices: [],
      };
      existing.quantitySold += quantity;
      existing.revenue = addMoney(existing.revenue, revenue);
      existing.cost = addMoney(existing.cost, cost);
      existing.profit = addMoney(existing.profit, profit);
      existing.prices.push(unitPrice || (quantity > 0 ? multiplyMoney(revenue, 1 / quantity) : 0));
      productSalesMap.set(productId, existing);

      const catExisting = categoryMap.get(category) || {
        quantitySold: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
      };
      catExisting.quantitySold += quantity;
      catExisting.revenue = addMoney(catExisting.revenue, revenue);
      catExisting.cost = addMoney(catExisting.cost, cost);
      catExisting.profit = addMoney(catExisting.profit, profit);
      categoryMap.set(category, catExisting);
    };

    const pushOrderLine = (item: any, revenue: number) => {
      const productId = item.product_id;
      const productName = item.products?.name || item.product_name || "Unknown Product";
      const category = item.products?.category || "Uncategorized";
      const quantity = Number(item.quantity || 0);
      const unitPrice = Number(item.unit_price || 0);
      const supplyPrice = Number(item.products?.supply_price || 0);
      const cost = multiplyMoney(supplyPrice, quantity);
      const profit = subtractMoney(revenue, cost);

      unitsFromOrders += quantity;
      revenueFromOrders = addMoney(revenueFromOrders, revenue);
      costFromOrders = addMoney(costFromOrders, cost);

      const existing = productSalesMap.get(productId) || {
        productId,
        productName,
        quantitySold: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
        prices: [],
      };
      existing.quantitySold += quantity;
      existing.revenue = addMoney(existing.revenue, revenue);
      existing.cost = addMoney(existing.cost, cost);
      existing.profit = addMoney(existing.profit, profit);
      existing.prices.push(unitPrice || (quantity > 0 ? multiplyMoney(revenue, 1 / quantity) : 0));
      productSalesMap.set(productId, existing);

      const catExisting = categoryMap.get(category) || {
        quantitySold: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
      };
      catExisting.quantitySold += quantity;
      catExisting.revenue = addMoney(catExisting.revenue, revenue);
      catExisting.cost = addMoney(catExisting.cost, cost);
      catExisting.profit = addMoney(catExisting.profit, profit);
      categoryMap.set(category, catExisting);
    };

    (bookings || []).forEach((booking: { booking_products?: unknown }) => {
      if (!booking.booking_products || !Array.isArray(booking.booking_products)) return;
      booking.booking_products.forEach((bp: unknown) => pushBookingLine(bp));
    });

    (sales || []).forEach((sale) => {
      if (!sale.product_order_items || !Array.isArray(sale.product_order_items)) return;
      const items = sale.product_order_items as Array<{
        id?: string;
        quantity?: number;
        unit_price?: number;
        total_price?: number;
      }>;
      const kept = saleLineKeptAmounts({
        lines: items.map((item, index) => ({
          id: String(item.id ?? index),
          lineTotal: lineCharge(item.total_price, Number(item.unit_price || 0), Number(item.quantity || 0)),
        })),
        subtotal: Number((sale as { subtotal?: number }).subtotal || 0),
        discountAmount: Number((sale as { discount_amount?: number }).discount_amount || 0),
        totalAmount: Number((sale as { total_amount?: number }).total_amount || 0),
        refundedAmount: Number((sale as { refunded_amount?: number }).refunded_amount || 0),
      });
      let orderUnits = 0;
      let orderRevenue = 0;
      items.forEach((item, index) => {
        const quantity = Number(item.quantity || 0);
        const gross = lineCharge(item.total_price, Number(item.unit_price || 0), quantity);
        const lineRevenue = gross > 0 ? (kept.get(String(item.id ?? index)) ?? 0) : 0;
        if (gross > 0 && lineRevenue <= 0) return;
        orderUnits += quantity;
        orderRevenue = addMoney(orderRevenue, lineRevenue);
        pushOrderLine(item, lineRevenue);
      });
      retailChannelOrders.push({
        order_source: sale.order_source,
        units: orderUnits,
        revenue: orderRevenue,
      });
    });

    const by_channel = computeOrderSourceBreakdown({ orders: retailChannelOrders });

    const totalProductsSold = Array.from(productSalesMap.values()).reduce((sum, p) => sum + p.quantitySold, 0);
    const totalRevenue = Array.from(productSalesMap.values()).reduce((sum, p) => addMoney(sum, p.revenue), 0);
    const totalCost = Array.from(productSalesMap.values()).reduce((sum, p) => addMoney(sum, p.cost), 0);
    const totalProfit = subtractMoney(totalRevenue, totalCost);
    const averageRevenuePerUnitSold = totalProductsSold > 0 ? multiplyMoney(totalRevenue, 1 / totalProductsSold) : 0;

    const topProducts = Array.from(productSalesMap.values())
      .map((product) => ({
        productId: product.productId,
        productName: product.productName,
        quantitySold: product.quantitySold,
        revenue: product.revenue,
        cost: product.cost,
        profit: product.profit,
        averagePrice:
          product.prices.length > 0
            ? multiplyMoney(product.prices.reduce((sum, pr) => addMoney(sum, pr), 0), 1 / product.prices.length)
            : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10);

    const productsByCategory = Array.from(categoryMap.entries())
      .map(([category, d]) => ({
        category,
        quantitySold: d.quantitySold,
        revenue: d.revenue,
        cost: d.cost,
        profit: d.profit,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const reportBasis =
      `Period ${fromYmd}–${toYmd} (${reportContext.timezone}). Two date bases are combined: ` +
      `appointment add-ons use bookings with scheduled_at in range and status in completed, confirmed, in_progress, checked_in; ` +
      `standalone retail uses product_orders created in range whose payment is paid, partially refunded, or refunded. ` +
      `Orders with order_source=appointment are excluded here because their lines are represented on booking_products. ` +
      `A stored line total of 0 stays 0. A walk-in order's discount and refund are shared across its lines, and a line whose kept amount is 0 is left out. Cost uses supply_price × quantity when the product has supply_price.`;

    return successResponse({
      timezone: reportContext.timezone,
      fromYmd,
      toYmd,
      reportBasis,
      basis: {
        bookingLines:
          "booking_products on appointments whose scheduled_at falls in the window (location applies to the booking when filtered).",
        orderLines:
          "product_order_items on paid, partially refunded, or refunded orders whose created_at falls in the window; appointment-mirror orders excluded. Revenue is the amount still kept after the order discount and refund.",
        profit: "Revenue minus Σ (supply_price × qty) where supply_price is stored on the product.",
        topProducts: "Top 10 products by aggregated line revenue in this period.",
        averageRevenuePerUnit:
          "totalRevenue ÷ total units sold across both sources (not an average per distinct SKU count).",
      },
      unitsFromBookings,
      revenueFromBookings,
      costFromBookings,
      unitsFromOrders,
      revenueFromOrders,
      costFromOrders,
      by_channel,
      totalProductsSold,
      totalRevenue,
      totalCost,
      totalProfit,
      averageProductValue: averageRevenuePerUnitSold,
      averageRevenuePerUnitSold,
      topProducts,
      productsByCategory,
      /** @deprecated use reportBasis */
      report_basis: reportBasis,
    });
  } catch (error) {
    console.error("Error in product sales report:", error);
    return handleApiError(error, "Failed to generate product sales report");
  }
}
