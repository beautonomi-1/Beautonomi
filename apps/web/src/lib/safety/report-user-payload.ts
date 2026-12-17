export const SAFETY_REPORT_REASONS = [
  "harassment",
  "threats",
  "scam",
  "no_show_or_payment",
  "other",
] as const;

export type SafetyReportReason = (typeof SAFETY_REPORT_REASONS)[number];

export const SAFETY_REPORT_SOURCES = ["booking", "conversation", "name_only"] as const;

export type SafetyReportSource = (typeof SAFETY_REPORT_SOURCES)[number];

export type ContextualUserReportInput = {
  reasonCode: string;
  description: string;
  source: SafetyReportSource | "";
  bookingId?: string | null;
  conversationId?: string | null;
  subjectName?: string | null;
  subjectDetail?: string | null;
};

export function isSafetyReportReason(value: string): value is SafetyReportReason {
  return (SAFETY_REPORT_REASONS as readonly string[]).includes(value);
}

export function canSubmitContextualUserReport(input: ContextualUserReportInput): boolean {
  if (!isSafetyReportReason(input.reasonCode)) return false;
  if (input.description.trim().length < 10) return false;
  if (input.source === "booking") return Boolean(input.bookingId?.trim());
  if (input.source === "conversation") return Boolean(input.conversationId?.trim());
  if (input.source === "name_only") {
    return (input.subjectName?.trim().length ?? 0) >= 2 && (input.subjectDetail?.trim().length ?? 0) >= 2;
  }
  return false;
}

export function buildContextualUserReportPayload(
  input: ContextualUserReportInput,
): Record<string, string> {
  const payload: Record<string, string> = {
    report_type: "safety_report_user",
    description: input.description.trim(),
    reason_code: input.reasonCode,
    identity_source: input.source,
  };
  if (input.source === "booking" && input.bookingId?.trim()) {
    payload.booking_id = input.bookingId.trim();
  }
  if (input.source === "conversation" && input.conversationId?.trim()) {
    payload.conversation_id = input.conversationId.trim();
  }
  if (input.source === "name_only") {
    payload.subject_name = input.subjectName?.trim() ?? "";
    payload.subject_detail = input.subjectDetail?.trim() ?? "";
  }
  return payload;
}

export function firstServiceTitle(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const offering = (row as { offering?: { title?: unknown } | Array<{ title?: unknown }> }).offering;
    const title = Array.isArray(offering) ? offering[0]?.title : offering?.title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return null;
}

export function formatReportCandidateLabel(parts: Array<string | null | undefined>): string {
  return parts.map((part) => part?.trim()).filter((part): part is string => Boolean(part)).join(" · ");
}

/** Salon owner id is private and is loaded with the service role, not embedded on a public provider row. */
export function reportableSalonOwner(ownerUserId: string | null | undefined, reporterId: string): string | null {
  const owner = ownerUserId?.trim() ?? "";
  if (!owner || owner === reporterId) return null;
  return owner;
}

export type SafetyCandidateOutcome = "ready" | "not_on_account" | "no_person";

/** Whether this account can name the other person on a booking or message. */
export function safetyCandidateOutcome(input: {
  isCustomer: boolean;
  isProviderSide: boolean;
  ownerUserId: string | null | undefined;
  customerUserId: string | null | undefined;
  reporterId: string;
}): SafetyCandidateOutcome {
  if (!input.isCustomer && !input.isProviderSide) return "not_on_account";
  if (input.isCustomer) {
    return reportableSalonOwner(input.ownerUserId, input.reporterId) ? "ready" : "no_person";
  }
  const client = input.customerUserId?.trim() ?? "";
  if (!client || client === input.reporterId) return "no_person";
  return "ready";
}

export function reportCandidatesPath(bookingId?: string | null, conversationId?: string | null): string {
  const params = new URLSearchParams();
  const booking = bookingId?.trim();
  const conversation = conversationId?.trim();
  if (booking) params.set("bookingId", booking);
  if (conversation) params.set("conversationId", conversation);
  const query = params.toString();
  return query ? `/api/me/safety/report-candidates?${query}` : "/api/me/safety/report-candidates";
}
