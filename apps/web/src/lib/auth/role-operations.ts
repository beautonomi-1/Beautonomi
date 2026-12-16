/**
 * How a salon actually runs:
 * - Books (ledger, VAT, payouts, exports): owner and manager.
 * - Till (checkout, retail orders, gift-card redeem): receptionist, senior stylist, manager, owner.
 * Taking a payment is not the same as reading the books.
 */
export const BOOKS_PERMISSIONS = ["manage_finance", "view_reports"] as const;

export const TILL_PERMISSIONS = ["view_sales", "create_sales", "process_payments"] as const;
