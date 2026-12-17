import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  forbiddenResponse,
  userHasProviderAccessAdmin,
} from "@/lib/supabase/api-helpers";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/requirePermission";
import { withEffectiveStatus } from "@/lib/invoices/provider-invoices-query";
import { providerInvoiceTodayYmd } from "@/lib/invoices/provider-money-locale";
import { isNonPayableInvoiceType } from "@/lib/invoices/provider-invoice-status";
import { rejectedFinancialFieldsForIssuedInvoice } from "@/lib/invoices/issued-invoice-guard";
import { multiplyMoney, percentOf, roundCurrency, sumMoney } from "@beautonomi/utils";

const invoiceLineItemSchema = z.object({
  line_item_type: z.enum(["platform_fee", "commission", "subscription", "transaction_fee", "adjustment", "other"]).optional().default("other"),
  description: z.string().min(1),
  quantity: z.coerce.number().nonnegative().default(1),
  unit_price: z.coerce.number().nonnegative(),
});

const updateInvoiceSchema = z.object({
  invoice_type: z.enum(["platform_fee", "commission", "subscription", "transaction_fee", "other"]).optional(),
  period_start: z.string().min(1).optional(),
  period_end: z.string().min(1).optional(),
  issue_date: z.string().min(1).optional(),
  due_date: z.string().min(1).optional(),
  tax_rate: z.coerce.number().min(0).max(100).optional(),
  status: z.enum(["draft", "sent", "paid", "partially_paid", "overdue", "cancelled", "refunded"]).optional(),
  description: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  line_items: z.array(invoiceLineItemSchema).min(1).optional(),
});

function calculateInvoiceTotals(lineItems: z.infer<typeof invoiceLineItemSchema>[], taxRate: number) {
  const normalizedItems = lineItems.map((item) => {
    const quantity = Number(item.quantity || 0);
    const unitPrice = Number(item.unit_price || 0);
    const totalPrice = multiplyMoney(unitPrice, quantity);
    return {
      line_item_type: item.line_item_type || "other",
      description: item.description,
      quantity,
      unit_price: unitPrice,
      total_price: totalPrice,
    };
  });
  const subtotal = normalizedItems.length ? sumMoney(...normalizedItems.map((item) => item.total_price)) : 0;
  const taxAmount = percentOf(subtotal, Number(taxRate || 0));
  const totalAmount = sumMoney(subtotal, taxAmount);
  return { normalizedItems, subtotal, taxAmount, totalAmount };
}

/**
 * GET /api/provider/invoices/[id]
 * Get a specific invoice
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const permissionCheck = await requirePermission("manage_finance", request);
    if (!permissionCheck.authorized) return permissionCheck.response!;
    const { user } = permissionCheck;
    const admin = getSupabaseAdmin();

    const { data: invoice, error } = await admin
      .from("provider_invoices")
      .select(
        `
        *,
        payment_methods:provider_payment_methods(id, name, type, last4),
        line_items:provider_invoice_line_items(*),
        payments:provider_invoice_payments(*)
      `
      )
      .eq("id", id)
      .maybeSingle();

    if (error) {
      throw error;
    }

    if (!invoice) {
      return handleApiError(
        new Error("Invoice not found"),
        "Invoice not found",
        "NOT_FOUND",
        404
      );
    }

    const invPid = (invoice as { provider_id?: string | null }).provider_id;
    if (!invPid) {
      return forbiddenResponse("Invalid invoice record");
    }
    if (!(await userHasProviderAccessAdmin(admin, user.id, invPid))) {
      return forbiddenResponse("You do not have access to this invoice");
    }

    const viewedAt = (invoice as { viewed_at?: string | null }).viewed_at;
    if (!viewedAt) {
      await admin
        .from("provider_invoices")
        .update({ viewed_at: new Date().toISOString() })
        .eq("id", id);
    }

    const today = await providerInvoiceTodayYmd(admin, invPid);
    return successResponse(withEffectiveStatus(invoice as Record<string, unknown>, today));
  } catch (error) {
    return handleApiError(error, "Failed to fetch invoice");
  }
}

/**
 * PATCH /api/provider/invoices/[id]
 *
 * Amend a platform invoice. Restricted to staff: providers receive these invoices,
 * they do not author them. Settlement is never expressed here — `paid` and
 * `partially_paid` are derived by the `update_invoice_amount_paid` trigger from
 * rows in `provider_invoice_payments`, so writing them directly would produce an
 * invoice that reads as settled with no payment behind it.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { user } = await requireRoleInApi(["superadmin"], request);
    const admin = getSupabaseAdmin();

    const { data: existing, error: loadErr } = await admin
      .from("provider_invoices")
      .select("id, provider_id, tax_rate, status, invoice_type")
      .eq("id", id)
      .maybeSingle();

    if (loadErr || !existing) {
      return handleApiError(
        new Error("Invoice not found"),
        "Invoice not found",
        "NOT_FOUND",
        404
      );
    }

    const invPid = (existing as { provider_id?: string | null }).provider_id;
    if (!invPid) {
      return forbiddenResponse("Invalid invoice record");
    }

    const body = await request.json();
    const validated = updateInvoiceSchema.parse(body);

    // F2-44: issued / paid invoices are immutable tax documents. Only status
    // transitions and notes may change; financial fields need a credit note.
    const rejectedFields = rejectedFinancialFieldsForIssuedInvoice(
      (existing as { status?: string | null }).status,
      validated as Record<string, unknown>,
    );
    if (rejectedFields.length > 0) {
      return handleApiError(
        new Error("Issued invoice is immutable"),
        `This invoice has been issued and cannot be edited (${rejectedFields.join(", ")}). Cancel it and issue a new invoice, or add notes.`,
        "INVOICE_IMMUTABLE",
        400,
      );
    }

    const existingType = (existing as { invoice_type?: string | null }).invoice_type;
    if (isNonPayableInvoiceType(existingType)) {
      const patchKeys = (Object.keys(validated) as (keyof typeof validated)[]).filter(
        (k) => validated[k] !== undefined,
      );
      const closingOnly =
        patchKeys.length === 1 &&
        patchKeys[0] === "status" &&
        (validated.status === "cancelled" || validated.status === "refunded");
      if (!closingOnly) {
        return handleApiError(
          new Error("Legacy platform fee invoices cannot be edited"),
          "Legacy platform fee invoices cannot be edited",
          "VALIDATION_ERROR",
          400,
        );
      }
    }

    const updates: Record<string, unknown> = {};

    if (validated.status) {
      if (validated.status === "paid" || validated.status === "partially_paid") {
        return handleApiError(
          new Error("Settlement status is derived from payments"),
          "Record a payment via /invoices/[id]/pay instead of setting this status directly.",
          "VALIDATION_ERROR",
          400,
        );
      }
      updates.status = validated.status;
      if (validated.status === "sent") {
        updates.sent_at = new Date().toISOString();
      }
    }

    if (validated.invoice_type !== undefined && isNonPayableInvoiceType(validated.invoice_type)) {
      return handleApiError(
        new Error("Platform fee and commission invoices are not issued to providers"),
        "Platform fee and commission invoices are not issued to providers",
        "VALIDATION_ERROR",
        400,
      );
    }

    for (const key of ["invoice_type", "period_start", "period_end", "issue_date", "due_date", "tax_rate", "description", "notes"] as const) {
      if (validated[key] !== undefined) updates[key] = validated[key];
    }

    let normalizedItems: ReturnType<typeof calculateInvoiceTotals>["normalizedItems"] | null = null;
    if (validated.line_items) {
      const taxRate = Number(validated.tax_rate ?? (existing as { tax_rate?: number | null }).tax_rate ?? 0);
      const totals = calculateInvoiceTotals(validated.line_items, taxRate);
      normalizedItems = totals.normalizedItems;
      updates.line_items = totals.normalizedItems;
      updates.subtotal = totals.subtotal;
      updates.tax_rate = taxRate;
      updates.tax_amount = totals.taxAmount;
      updates.total_amount = totals.totalAmount;
    }

    const { data: invoice, error } = await admin
      .from("provider_invoices")
      .update(updates)
      .eq("id", id)
      .eq("provider_id", invPid)
      .select()
      .single();

    if (error) {
      throw error;
    }

    if (normalizedItems) {
      const { error: deleteError } = await admin
        .from("provider_invoice_line_items")
        .delete()
        .eq("invoice_id", id);
      if (deleteError) throw deleteError;
      const { error: insertError } = await admin.from("provider_invoice_line_items").insert(
        normalizedItems.map((item) => ({
          invoice_id: id,
          ...item,
        }))
      );
      if (insertError) throw insertError;
    }

    return successResponse(invoice);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return handleApiError(error, "Invalid invoice data", "VALIDATION_ERROR", 400);
    }
    return handleApiError(error, "Failed to update invoice");
  }
}
