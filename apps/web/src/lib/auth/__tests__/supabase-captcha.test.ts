import { describe, expect, it } from "vitest";
import {
  captchaTokenFromBody,
  isSupabaseCaptchaRejection,
} from "@/lib/auth/supabase-captcha";

describe("supabase captcha", () => {
  it("reads a trimmed captcha token from the request body", () => {
    expect(captchaTokenFromBody({ captcha_token: "  abc  " })).toBe("abc");
    expect(captchaTokenFromBody({})).toBe("");
    expect(captchaTokenFromBody(null)).toBe("");
  });

  it("recognizes GoTrue captcha rejections", () => {
    expect(
      isSupabaseCaptchaRejection(
        "captcha protection: request disallowed (no captcha_token found)",
      ),
    ).toBe(true);
    expect(isSupabaseCaptchaRejection("captcha verification process failed")).toBe(true);
    expect(isSupabaseCaptchaRejection("Invalid login credentials")).toBe(false);
  });
});
