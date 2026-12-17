import { describe, expect, it } from "vitest";
import { bulkApproveSkipMessage } from "./bulk-approve-skip-message";

describe("bulkApproveSkipMessage", () => {
  it("returns null when nothing was skipped", () => {
    expect(bulkApproveSkipMessage({ skipped_count: 0, skipped: [] })).toBeNull();
  });

  it("shows the server reason, including a self-approval block", () => {
    expect(
      bulkApproveSkipMessage({
        skipped_count: 1,
        skipped: [
          {
            reason: "Dual control: the user who requested a payout cannot approve it.",
          },
        ],
      }),
    ).toBe(
      "1 payout skipped. Dual control: the user who requested a payout cannot approve it.",
    );
  });

  it("keeps two distinct reasons and drops a repeated one", () => {
    expect(
      bulkApproveSkipMessage({
        skipped_count: 3,
        skipped: [
          { reason: "Payout is paid, not pending" },
          { reason: "Payout is paid, not pending" },
          { reason: "Payout not found" },
        ],
      }),
    ).toBe("3 payouts skipped. Payout is paid, not pending Payout not found");
  });
});
