import { describe, expect, it } from "vitest";
import {
  isSupabaseWeakPasswordError,
  messageFromSupabasePasswordError,
} from "@/lib/auth/supabase-password-errors";

describe("supabase-password-errors", () => {
  it("detects weak_password code", () => {
    expect(isSupabaseWeakPasswordError({ code: "weak_password", message: "x" })).toBe(true);
  });

  it("maps breach message", () => {
    expect(messageFromSupabasePasswordError("Password is known to be weak and easy to guess")).toContain(
      "data breach",
    );
  });
});