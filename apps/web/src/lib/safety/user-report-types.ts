export const USER_REPORT_TYPE_CUSTOMER_PROVIDER = "customer_reported_provider" as const;
export const USER_REPORT_TYPE_PROVIDER_CUSTOMER = "provider_reported_customer" as const;
export const USER_REPORT_TYPE_SAFETY_HUB = "safety_report_user" as const;

export const USER_REPORT_TYPES = [
  USER_REPORT_TYPE_CUSTOMER_PROVIDER,
  USER_REPORT_TYPE_PROVIDER_CUSTOMER,
  USER_REPORT_TYPE_SAFETY_HUB,
] as const;

export type UserReportType = (typeof USER_REPORT_TYPES)[number];

export type UserReportSafetyInsert = {
  conversationId: string | null;
  reasonCode: string | null;
  identitySource: string | null;
  subjectName: string | null;
  subjectDetail: string | null;
};

/** Safety reports store how the person was identified. Other report types keep the original columns. */
export function buildUserReportInsert(input: {
  reporterId: string;
  reportedUserId: string | null;
  reportType: string;
  description: string;
  bookingId: string | null;
  tenantId: string | null;
  safety?: UserReportSafetyInsert | null;
}): Record<string, unknown> {
  const row: Record<string, unknown> = {
    reporter_id: input.reporterId,
    reported_user_id: input.reportedUserId,
    report_type: input.reportType,
    description: input.description,
    booking_id: input.bookingId,
    tenant_id: input.tenantId,
    status: "pending",
  };
  if (input.safety) {
    row.conversation_id = input.safety.conversationId;
    row.reason_code = input.safety.reasonCode;
    row.identity_source = input.safety.identitySource;
    row.subject_name = input.safety.subjectName;
    row.subject_detail = input.safety.subjectDetail;
  }
  return row;
}

export function isMissingUserReportColumnError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    /does not exist/i.test(message) ||
    /schema cache/i.test(message)
  );
}

export function labelForUserReportType(type: string): string {
  switch (type) {
    case USER_REPORT_TYPE_CUSTOMER_PROVIDER:
      return "Customer reported provider";
    case USER_REPORT_TYPE_PROVIDER_CUSTOMER:
      return "Provider reported customer";
    case USER_REPORT_TYPE_SAFETY_HUB:
      return "Safety hub user report";
    default:
      return type.replace(/_/g, " ");
  }
}
