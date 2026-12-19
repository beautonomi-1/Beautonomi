import { describe, expect, it, vi } from "vitest";
import { reportStatementMismatch } from "../statement-mismatch";

const totals = { balance_due: 0, gross_paid: 213.2, refunded: 20 } as never;

describe("reportStatementMismatch", () => {
  it("stays silent when legacy fields agree within one cent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fields = reportStatementMismatch("customer_receipt", "bk-1", { totals }, {
      balance_due: 0.004,
      amount_paid: 213.2,
      total_refunded: 20,
    });
    expect(fields).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("names every legacy field that disagrees with the statement", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fields = reportStatementMismatch("provider_receipt", "bk-2", { totals }, {
      balance_due: 20,
      amount_paid: 193.2,
      total_refunded: 20,
    });
    expect(fields).toEqual(["balance_due", "amount_paid"]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("ignores legacy fields that are absent", () => {
    const fields = reportStatementMismatch("customer_booking_detail", "bk-3", { totals }, {});
    expect(fields).toEqual([]);
  });
});
