import { fromSupabaseAuthError, isSupabaseCaptchaRejection } from "@/lib/auth/supabase-captcha";

describe("supabase captcha", () => {
  it("recognizes a missing captcha token", () => {
    expect(
      isSupabaseCaptchaRejection(
        "captcha protection: request disallowed (no captcha_token found)",
      ),
    ).toBe(true);
    expect(isSupabaseCaptchaRejection("Invalid login credentials")).toBe(false);
  });

  it("replaces the GoTrue captcha error with the security-check message", () => {
    const result = fromSupabaseAuthError(
      "captcha protection: request disallowed (no captcha_token found)",
    );
    expect(result.captchaRequired).toBe(true);
    expect(result.error.message).toBe("Complete the security check and try again.");
  });

  it("maps invalid credentials to a friendly message", () => {
    const result = fromSupabaseAuthError("Invalid login credentials");
    expect(result.error.message).toBe("Email or password is incorrect.");
  });
});
