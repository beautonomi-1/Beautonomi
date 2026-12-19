import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("apply_additional_charge_refund_state execute grants", () => {
  it("revokes anon and authenticated execute in the create and follow-up migrations", () => {
    const created = readFileSync(
      resolve(process.cwd(), "../../supabase/migrations/10326_apply_additional_charge_refund_state.sql"),
      "utf8",
    );
    const revoked = readFileSync(
      resolve(process.cwd(), "../../supabase/migrations/10329_revoke_additional_charge_refund_state_execute.sql"),
      "utf8",
    );
    for (const sql of [created, revoked]) {
      expect(sql).toContain("FROM anon, authenticated");
      expect(sql).toContain("TO service_role");
    }
  });
});
