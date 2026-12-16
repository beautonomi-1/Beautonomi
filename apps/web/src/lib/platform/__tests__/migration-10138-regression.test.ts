import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("migration 10138 security hardening (regression anchors)", () => {
  const sql = readFileSync(
    resolve(process.cwd(), "../../supabase/migrations/10138_audit_security_hardening.sql"),
    "utf8",
  );

  it("documents payment uniqueness and additional-charge guards", () => {
    expect(sql).toMatch(/additional_charges/i);
    expect(sql).toMatch(/gift/i);
    expect(sql).toMatch(/unique/i);
  });
});