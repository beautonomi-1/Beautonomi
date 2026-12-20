import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("10328_booking_money_realtime_publication migration", () => {
  it("adds booking_refunds and booking_payments to supabase_realtime idempotently", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "../../supabase/migrations/10328_booking_money_realtime_publication.sql"),
      "utf8",
    );
    expect(sql).toContain("ADD TABLE public.booking_refunds");
    expect(sql).toContain("ADD TABLE public.booking_payments");
    expect(sql).toContain("tablename = 'booking_refunds'");
    expect(sql).toContain("tablename = 'booking_payments'");
  });
});
