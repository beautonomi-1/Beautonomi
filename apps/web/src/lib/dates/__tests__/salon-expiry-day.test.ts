import { describe, expect, it } from "vitest";
import { formatDateYmd } from "@/lib/dates/provider-tz";
import { salonExpiryEndIsoFromYmd, salonExpiryYmdFromIso } from "@/lib/dates/salon-expiry-day";

const JHB = "Africa/Johannesburg";
const YMD = "2026-06-15";

describe("salon expiry day", () => {
  it("round-trips the salon calendar day in Johannesburg", () => {
    const endIso = salonExpiryEndIsoFromYmd(YMD, JHB);
    expect(endIso).toBeDefined();
    const instant = new Date(endIso!);
    expect(formatDateYmd(instant, JHB)).toBe(YMD);
    expect(instant.toISOString()).toBe("2026-06-15T21:59:59.999Z");
  });

  it("reads the salon day when the stored instant falls on the next UTC date", () => {
    const la = "America/Los_Angeles";
    const endIso = salonExpiryEndIsoFromYmd(YMD, la)!;
    expect(salonExpiryYmdFromIso(endIso, la)).toBe(YMD);
    expect(endIso.split("T")[0]).not.toBe(YMD);
  });
});