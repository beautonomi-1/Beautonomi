import { describe, expect, it } from "vitest";
import {
  buildContextualUserReportPayload,
  canSubmitContextualUserReport,
  firstServiceTitle,
  reportCandidatesPath,
  reportableSalonOwner,
  safetyCandidateOutcome,
} from "../report-user-payload";

describe("contextual user report payload", () => {
  it("requires a reason, a description, and a person the reporter can point at", () => {
    expect(
      canSubmitContextualUserReport({
        reasonCode: "harassment",
        description: "too short",
        source: "booking",
        bookingId: "6f1c2a3b-0000-4000-8000-000000000001",
      }),
    ).toBe(false);
    expect(
      canSubmitContextualUserReport({
        reasonCode: "harassment",
        description: "they threatened me after the visit",
        source: "booking",
        bookingId: "6f1c2a3b-0000-4000-8000-000000000001",
      }),
    ).toBe(true);
    expect(
      canSubmitContextualUserReport({
        reasonCode: "scam",
        description: "they asked me to pay outside the app",
        source: "name_only",
        subjectName: "Lerato",
        subjectDetail: "Glow Studio last Tuesday",
      }),
    ).toBe(true);
    expect(
      canSubmitContextualUserReport({
        reasonCode: "scam",
        description: "they asked me to pay outside the app",
        source: "name_only",
        subjectName: "L",
        subjectDetail: "Glow Studio last Tuesday",
      }),
    ).toBe(false);
  });

  it("sends the booking or the typed name, never a handle", () => {
    expect(
      buildContextualUserReportPayload({
        reasonCode: "threats",
        description: "they threatened me after the visit",
        source: "booking",
        bookingId: " 6f1c2a3b-0000-4000-8000-000000000001 ",
      }),
    ).toEqual({
      report_type: "safety_report_user",
      description: "they threatened me after the visit",
      reason_code: "threats",
      identity_source: "booking",
      booking_id: "6f1c2a3b-0000-4000-8000-000000000001",
    });
    expect(
      buildContextualUserReportPayload({
        reasonCode: "other",
        description: "something else happened at the salon",
        source: "name_only",
        subjectName: " Anne ",
        subjectDetail: " downtown salon in March ",
      }).subject_name,
    ).toBe("Anne");
  });

  it("asks the server for the opened booking even when it is not in the recent list", () => {
    expect(reportCandidatesPath()).toBe("/api/me/safety/report-candidates");
    expect(
      reportCandidatesPath("6f1c2a3b-0000-4000-8000-000000000001", ""),
    ).toBe("/api/me/safety/report-candidates?bookingId=6f1c2a3b-0000-4000-8000-000000000001");
  });

  it("names the salon for a customer and the client for the salon", () => {
    expect(
      safetyCandidateOutcome({
        isCustomer: true,
        isProviderSide: true,
        ownerUserId: "owner-1",
        customerUserId: "customer-1",
        reporterId: "customer-1",
      }),
    ).toBe("ready");
    expect(
      safetyCandidateOutcome({
        isCustomer: false,
        isProviderSide: true,
        ownerUserId: "owner-1",
        customerUserId: "customer-1",
        reporterId: "owner-1",
      }),
    ).toBe("ready");
    expect(
      safetyCandidateOutcome({
        isCustomer: true,
        isProviderSide: false,
        ownerUserId: null,
        customerUserId: "customer-1",
        reporterId: "customer-1",
      }),
    ).toBe("no_person");
    expect(
      safetyCandidateOutcome({
        isCustomer: false,
        isProviderSide: false,
        ownerUserId: "owner-1",
        customerUserId: "customer-1",
        reporterId: "stranger",
      }),
    ).toBe("not_on_account");
  });

  it("does not treat the reporter as the salon they would report", () => {
    expect(reportableSalonOwner("owner-1", "customer-1")).toBe("owner-1");
    expect(reportableSalonOwner("owner-1", "owner-1")).toBeNull();
    expect(reportableSalonOwner(null, "customer-1")).toBeNull();
  });

  it("reads the first service title from a booking embed", () => {
    expect(
      firstServiceTitle([{ offering: { title: " Braids " } }, { offering: { title: "Trim" } }]),
    ).toBe("Braids");
    expect(firstServiceTitle([{ offering: [{ title: "Cut" }] }])).toBe("Cut");
  });
});
