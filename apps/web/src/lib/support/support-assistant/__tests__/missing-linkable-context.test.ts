import { describe, expect, it } from "vitest";
import { clarifyingQuestionForMissingSupportContext } from "../missing-linkable-context";

describe("clarifyingQuestionForMissingSupportContext", () => {
  it("asks for a booking when a linkable category has no record", () => {
    const q = clarifyingQuestionForMissingSupportContext({
      category: "payment_refund",
      supportContextId: null,
      recentRecordCount: 0,
      userText: "I want my money back",
    });
    expect(q).toMatch(/booking number/i);
  });

  it("does not interrupt when the customer already supplied a reference", () => {
    expect(
      clarifyingQuestionForMissingSupportContext({
        category: "payment_refund",
        supportContextId: null,
        recentRecordCount: 0,
        userText: "Refund BTN-1042 please",
      }),
    ).toBeNull();
  });

  it("does not ask when the ticket is already linked or the category is not linkable", () => {
    expect(
      clarifyingQuestionForMissingSupportContext({
        category: "account_delete",
        supportContextId: null,
        recentRecordCount: 0,
        userText: "delete me",
      }),
    ).toBeNull();
    expect(
      clarifyingQuestionForMissingSupportContext({
        category: "payment_refund",
        supportContextId: "ctx-1",
        recentRecordCount: 0,
        userText: "status?",
      }),
    ).toBeNull();
  });
});