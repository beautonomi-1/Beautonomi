import { categoryExpectsLinkableRecord } from "./categories";

/** Booking/order-shaped tokens already present in the customer message. */
const RECORD_REF = /\b(?:BTN|ORD|GC)[- ]?[A-Z0-9]{3,}\b|\b\d{4,}\b/i;

/**
 * Ask for the missing booking or order before the model answers, when the
 * category requires a linked record and neither the ticket nor recent history
 * has one. A reference already typed by the customer is left for auto-link.
 */
export function clarifyingQuestionForMissingSupportContext(params: {
  category: string | null | undefined;
  supportContextId: string | null | undefined;
  recentRecordCount: number;
  userText: string;
}): string | null {
  if (params.supportContextId) return null;
  if (!categoryExpectsLinkableRecord(params.category)) return null;
  if (params.recentRecordCount > 0) return null;
  if (RECORD_REF.test(params.userText)) return null;

  if (String(params.category ?? "").startsWith("order_")) {
    return "I can help with this order, but nothing is linked to the ticket yet. Reply with the order number and I will look it up.";
  }
  return "I can help with this booking or payment, but nothing is linked to the ticket yet. Reply with the booking number (BTN-…) and I will look it up.";
}