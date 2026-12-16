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
import {
  filterProductOrdersForLocation,
  getProviderReportContext,
  reportDateRangeFromParams,
  type LocationLinkedProductOrderRow,
} from "@/lib/reports/provider-report-utils";
import { MAX_REPORT_DAYS } from "@/lib/reports/constants";
import { fetchAllPaged, fetchInIdChunks } from "@/lib/provider-ops/postgrest-unbounded";
import { addMoney, multiplyMoney } from "@beautonomi/utils";
import { saleLineKeptAmounts } from "@/lib/payroll/commission-calculator";
import { dashboardBookingLocationOrFilter } from "@/lib/server/provider/dashboard-booking-location-filter";

/** Orders query shape — ids preserved through location filter */
type ProductOrderTopRow = LocationLinkedProductOrderRow & {
  id: string;
  subtotal?: number | null;
  discount_amount?: number | null;
  total_amount?: number | null;
  refunded_amount?: number | null;
};

function lineRevenue(qty: number, unitPrice: number, totalPrice: unknown): number {
  if (totalPrice != null && totalPrice !== "") {
    const n = Number(totalPrice);
    if (Number.isFinite(n)) return n;
  }
  return multiplyMoney(Number(unitPrice) || 0, qty);
}

/**
 * GET /api/provider/reports/products/top
 *
 * Ranks products by **aggregated line revenue** from:
 * - `booking_products` on bookings whose **scheduled_at** is in range (statuses: completed, confirmed, in_progress, checked_in).
 * - **Paid** `product_orders` whose **created_at** is in range; rows with `order_source = appointment` excluded (those lines appear on bookings).
 *
 * `timesSold` = count of **line rows** (one booking_products row or one product_order_items row), not appointments or orders.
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

    const limitRaw = parseInt(searchParams.get("limit") || "50", 10);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 50, 1), 200);

    const locationId = searchParams.get("location_id") || undefined;

    const [bookings, ordersRaw] = await Promise.all([
      fetchAllPaged<{ id: string; scheduled_at?: string }>(async (from, to) => {
        let bookingsQuery = supabaseAdmin
          .from("bookings")
          .select("id, scheduled_at")
          .eq("provider_id", providerId)
          .in("status", ["completed", "confirmed", "in_progress", "checked_in"])
          .gte("scheduled_at", fromDate.toISOString())
          .lte("scheduled_at", toDate.toISOString());
        if (locationId) {
          bookingsQuery = bookingsQuery.or(dashboardBookingLocationOrFilter(locationId));
        }
        const { data, error } = await bookingsQuery
          .order("scheduled_at", { ascending: true })
          .range(from, to);
        return { data, error };
      }, 20_000),
      fetchAllPaged<ProductOrderTopRow>(async (from, to) => {
        const { data, error } = await supabaseAdmin
          .from("product_orders")
          .select("id, created_at, fulfillment_type, collection_location_id, subtotal, discount_amount, total_amount, refunded_amount")
          .eq("provider_id", providerId)
          .in("payment_status", ["paid", "partially_refunded", "refunded"])
          .or("order_source.is.null,order_source.neq.appointment")
          .gte("created_at", fromDate.toISOString())
          .lte("created_at", toDate.toISOString())
          .order("created_at", { ascending: true })
          .range(from, to);
        return { data, error };
      }, 20_000),
    ]);

    const bookingIds = bookings.map((b) => b.id);
    const orders = await filterProductOrdersForLocation<ProductOrderTopRow>(
      supabaseAdmin,
      providerId,
      ordersRaw,
      locationId,
    );
    const orderIds = orders.map((s) => s.id);

    let bookingProducts: Array<Record<string, unknown>> = [];
    let bookingProductsError: { message?: string } | null = null;
    if (bookingIds.length > 0) {
      try {
        bookingProducts = await fetchInIdChunks<Record<string, unknown>>(
          bookingIds,
          (slice) =>
            supabaseAdmin.from("booking_products").select(`
        id,
        product_id,
        quantity,
        unit_price,
        total_price,
        products (
          id,
          name,
          category,
          retail_price
        )
      `).in("booking_id", slice),
          { throwOnError: true },
        );
      } catch (err) {
        bookingProductsError = err as { message?: string };
      }
    }

    let orderItems: Array<Record<string, unknown>> = [];
    let orderItemsError: unknown = null;
    if (orderIds.length > 0) {
      try {
        orderItems = await fetchInIdChunks<Record<string, unknown>>(
          orderIds,
          (slice) =>
            supabaseAdmin
              .from("product_order_items")
              .select(`
        id,
        order_id,
        product_id,
        product_name,
        quantity,
        unit_price,
        total_price
      `)
              .in("order_id", slice),
          { throwOnError: true },
        );
      } catch (err) {
        orderItemsError = err;
      }
    }

    const orderItemProductIds = new Set<string>();
    orderItems?.forEach((item: { product_id?: string }) => {
      if (item.product_id) orderItemProductIds.add(item.product_id);
    });

    const orderItemProductMap = new Map<string, { name: string; category: string; retail_price: number }>();
    if (orderItemProductIds.size > 0) {
      const productsData = await fetchInIdChunks<{
        id: string;
        name?: string;
        category?: string;
        retail_price?: unknown;
      }>(Array.from(orderItemProductIds), (slice) =>
        supabaseAdmin.from("products").select("id, name, category, retail_price").in("id", slice),
      );

      productsData.forEach((p) => {
        orderItemProductMap.set(p.id, {
          name: p.name || "Unknown",
          category: p.category || "Uncategorized",
          retail_price: Number(p.retail_price || 0),
        });
      });
    }

    if (bookingProductsError && !bookingProductsError.message.includes("booking_products")) {
      console.error("Error fetching booking products:", bookingProductsError);
    }
    if (orderItemsError) {
      console.error("Error fetching product order items:", orderItemsError);
    }

    const productMap = new Map<
      string,
      {
        productId: string;
        productName: string;
        category: string;
        totalQuantity: number;
        totalRevenue: number;
        averagePrice: number;
        timesSold: number;
      }
    >();

    bookingProducts?.forEach((bp: Record<string, unknown>) => {
      const product = bp.products as { id?: string; name?: string; category?: string } | null;
      if (!product?.id) return;

      const productId = product.id;
      const existing = productMap.get(productId) || {
        productId,
        productName: product.name || "Unknown",
        category: product.category || "Uncategorized",
        totalQuantity: 0,
        totalRevenue: 0,
        averagePrice: 0,
        timesSold: 0,
      };

      const quantity = Number(bp.quantity || 1);
      const price = lineRevenue(quantity, Number(bp.unit_price || 0), Number(bp.total_price || 0));

      existing.totalQuantity += quantity;
      existing.totalRevenue = addMoney(existing.totalRevenue, price);
      existing.timesSold += 1;
      productMap.set(productId, existing);
    });

    const keptByLine = new Map<string, number>();
    const itemsByOrder = new Map<string, Array<Record<string, unknown>>>();
    for (const item of orderItems) {
      const orderId = String(item.order_id || "");
      const list = itemsByOrder.get(orderId) || [];
      list.push(item);
      itemsByOrder.set(orderId, list);
    }
    const orderById = new Map(orders.map((order) => [order.id, order]));
    for (const [orderId, rows] of itemsByOrder) {
      const order = orderById.get(orderId);
      const kept = saleLineKeptAmounts({
        lines: rows.map((row, index) => ({
          id: String(row.id ?? index),
          lineTotal: lineRevenue(Number(row.quantity || 0), Number(row.unit_price || 0), row.total_price),
        })),
        subtotal: Number(order?.subtotal || 0),
        discountAmount: Number(order?.discount_amount || 0),
        totalAmount: Number(order?.total_amount || 0),
        refundedAmount: Number(order?.refunded_amount || 0),
      });
      for (const [lineId, amount] of kept) keptByLine.set(orderId + ":" + lineId, amount);
    }

    orderItems?.forEach((item: Record<string, unknown>, index: number) => {
      if (!item.product_id) return;

      const productInfo = orderItemProductMap.get(item.product_id as string);
      const productId = item.product_id as string;
      const existing = productMap.get(productId) || {
        productId,
        productName: productInfo?.name || (item.product_name as string) || "Unknown",
        category: productInfo?.category || "Uncategorized",
        totalQuantity: 0,
        totalRevenue: 0,
        averagePrice: 0,
        timesSold: 0,
      };

      const quantity = Number(item.quantity || 1);
      const gross = lineRevenue(quantity, Number(item.unit_price || 0), item.total_price);
      const price = gross > 0 ? (keptByLine.get(`${String(item.order_id || "")}:${String(item.id ?? index)}`) ?? 0) : 0;
      if (gross > 0 && price <= 0) return;

      existing.totalQuantity += quantity;
      existing.totalRevenue = addMoney(existing.totalRevenue, price);
      existing.timesSold += 1;
      productMap.set(productId, existing);
    });

    const topProducts = Array.from(productMap.values())
      .map((product) => ({
        ...product,
        averagePrice: product.totalQuantity > 0 ? multiplyMoney(product.totalRevenue, 1 / product.totalQuantity) : 0,
      }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue)
      .slice(0, limit);

    const allProducts = Array.from(productMap.values());
    const totalProductsSold = allProducts.reduce((sum, p) => sum + p.totalQuantity, 0);
    const totalRevenue = allProducts.reduce((sum, p) => addMoney(sum, p.totalRevenue), 0);

    const reportBasis =
      `Period ${fromYmd}–${toYmd} (${reportContext.timezone}). Products ranked by total line revenue from ` +
      `booking_products on appointments with scheduled_at in range (status completed, confirmed, in_progress, checked_in) ` +
      `plus product_order_items on paid, partly refunded, or refunded orders with created_at in range (appointment-mirror orders excluded). ` +
      `A stored line total of 0 stays 0. An order discount or refund is shared across its lines, and a line whose kept amount is 0 is left out. ` +
      `Summary totals are across every distinct product with sales in the window; the table shows the top ${limit} by revenue.`;

    return successResponse({
      timezone: reportContext.timezone,
      fromYmd,
      toYmd,
      limit,
      reportBasis,
      basis: {
        bookingLines:
          "booking_products rows tied to bookings whose scheduled_at falls in the filter window (and booking location when location_id is set).",
        orderLines:
          "product_order_items on paid, partly refunded, or refunded orders whose created_at falls in the window; appointment-source orders excluded.",
        revenue: "Per line: the stored total, including 0. A walk-in order then keeps only the share left after its discount and refund.",
        ranking: `Products sorted by sum of line revenue; list truncated to ${limit} (max 200 via limit query param).`,
        timesSold:
          "Increments once per booking_products row or product_order_items row for this SKU — not bookings or orders.",
        averages: "averagePrice is totalRevenue ÷ totalQuantity for that product in this window.",
      },
      topProducts,
      totalProductsSold,
      totalRevenue,
      report_basis: reportBasis,
    });
  } catch (error) {
    console.error("Error in top products report:", error);
    return handleApiError(error, "Failed to generate top products report");
  }
}
