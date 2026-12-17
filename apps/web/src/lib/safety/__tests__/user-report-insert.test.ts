import { describe, expect, it } from "vitest";
import {
  buildUserReportInsert,
  isMissingUserReportColumnError,
} from "../user-report-types";

describe("user report insert", () => {
  it("leaves salon and client reports on the original columns", () => {
    const row = buildUserReportInsert({
      reporterId: "customer-1",
      reportedUserId: "owner-1",
      reportType: "customer_reported_provider",
      description: "The salon cancelled and kept the deposit.",
      bookingId: "6f1c2a3b-0000-4000-8000-000000000001",
      tenantId: "tenant-1",
    });
    expect(row).not.toHaveProperty("identity_source");
    expect(row).not.toHaveProperty("conversation_id");
    expect(row.reported_user_id).toBe("owner-1");
    expect(row.report_type).toBe("customer_reported_provider");
  });

  it("stores how a safety report identified the person", () => {
    const row = buildUserReportInsert({
      reporterId: "customer-1",
      reportedUserId: null,
      reportType: "safety_report_user",
      description: "They asked me to pay outside the app.",
      bookingId: null,
      tenantId: "tenant-1",
      safety: {
        conversationId: null,
        reasonCode: "scam",
        identitySource: "name_only",
        subjectName: "Someone at the market",
        subjectDetail: "Saturday outside Glow Studio",
      },
    });
    expect(row.reported_user_id).toBeNull();
    expect(row.identity_source).toBe("name_only");
    expect(row.reason_code).toBe("scam");
    expect(row.subject_name).toBe("Someone at the market");
  });

  it("recognises a database that has not added the safety columns yet", () => {
    expect(isMissingUserReportColumnError({ code: "42703", message: "column conversation_id does not exist" })).toBe(true);
    expect(isMissingUserReportColumnError({ code: "PGRST204", message: "Could not find the column in the schema cache" })).toBe(true);
    expect(isMissingUserReportColumnError({ code: "23514", message: "check constraint" })).toBe(false);
  });
});
