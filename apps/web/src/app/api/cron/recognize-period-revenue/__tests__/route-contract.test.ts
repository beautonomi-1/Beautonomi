import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const webRoot = join(process.cwd(), "src");

function readSrc(relativePath: string): string {
  return readFileSync(join(webRoot, relativePath), "utf8");
}

describe("deferred revenue recognition cron contract", () => {
  it("lists active tenants with is_active and catches up missed recognition days", () => {
    const revenue = readSrc("app/api/cron/recognize-period-revenue/route.ts");
    const breakage = readSrc("app/api/cron/recognize-gift-card-breakage/route.ts");

    expect(revenue).toMatch(/\.eq\("is_active", true\)/);
    expect(revenue).not.toMatch(/\.eq\("status", "active"\)/);
    expect(revenue).toMatch(/provider_subscription_payment/);
    expect(revenue).toMatch(/term_start/);
    expect(breakage).toMatch(/\.eq\("is_active", true\)/);
    expect(breakage).not.toMatch(/\.eq\("status", "active"\)/);
  });

  it("counts membership earnings from membership_provider_earnings", () => {
    const finance = readSrc("app/api/provider/finance/route.ts");
    expect(finance).toMatch(/transaction_type === "membership_provider_earnings"/);
    expect(finance).toMatch(/membership_earnings_total: membershipEarningsTotal/);
  });
});
