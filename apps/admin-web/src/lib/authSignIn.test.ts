import { describe, expect, it } from "vitest";
import { SignInCaptchaRequiredError } from "./authSignIn";

describe("authSignIn", () => {
  it("SignInCaptchaRequiredError is tagged for LoginPage handling", () => {
    const err = new SignInCaptchaRequiredError();
    expect(err.captchaRequired).toBe(true);
    expect(err.name).toBe("SignInCaptchaRequiredError");
  });
});