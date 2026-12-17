import { describe, expect, it } from "vitest";
import {
  assertUuid,
  escapeOrSearchTerm,
  isUuid,
  parsePayoutTransferStatus,
} from "@/lib/supabase/postgrest-safe";

describe("postgrest-safe", () => {
  it("isUuid accepts canonical v4 ids", () => {
    expect(isUuid("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isUuid("not-a-uuid")).toBe(false);
  });

  it("assertUuid throws on invalid ids", () => {
    expect(() => assertUuid("bad")).toThrow(/UUID/);
  });

  it("escapeOrSearchTerm strips filter metacharacters and caps length", () => {
    expect(escapeOrSearchTerm("  foo(bar)%  ")).toBe("foobar");
    expect(escapeOrSearchTerm("a,b\\c")).toBe("abc");
    expect(escapeOrSearchTerm("x".repeat(120)).length).toBe(100);
  });

  it("parsePayoutTransferStatus accepts known values and ignores unknown", () => {
    expect(parsePayoutTransferStatus("pending")).toBe("pending");
    expect(parsePayoutTransferStatus("OTP")).toBe("otp");
    expect(parsePayoutTransferStatus("weird")).toBeNull();
    expect(parsePayoutTransferStatus("")).toBeNull();
  });
});