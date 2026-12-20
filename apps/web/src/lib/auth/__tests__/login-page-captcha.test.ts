import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("login page captcha", () => {
  const source = readFileSync(resolve(__dirname, "../../../app/login/page.tsx"), "utf8");

  it("shows one Turnstile challenge below the form fields", () => {
    const widgets = source.match(/<AuthTurnstile\b/g) ?? [];
    expect(widgets).toHaveLength(1);
    const widgetAt = source.indexOf("<AuthTurnstile");
    const firstStepAt = source.indexOf("Phone: enter number");
    const phoneFieldAt = source.indexOf('htmlFor="login-phone"');
    expect(widgetAt).toBeGreaterThan(0);
    expect(firstStepAt).toBeGreaterThan(0);
    expect(phoneFieldAt).toBeGreaterThan(firstStepAt);
    expect(source).toContain("{captchaSlot}");
    expect(source.indexOf("{captchaSlot}")).toBeGreaterThan(phoneFieldAt);
  });

  it("does not send a code or password until the challenge token exists", () => {
    expect(source).toContain("const captchaBlocked = captchaRequired && turnstileEnabled && !captchaToken");
    expect(source).toContain('t("web.global.loginModal.sendCode")');
    const sendCodeButton = source.slice(
      source.indexOf('t("web.global.loginModal.sendCode")') - 400,
      source.indexOf('t("web.global.loginModal.sendCode")'),
    );
    expect(sendCodeButton).toContain("captchaBlocked");
    expect(source).toContain('data-testid="login-submit"');
    const passwordButton = source.slice(
      source.indexOf('data-testid="login-submit"') - 220,
      source.indexOf('data-testid="login-submit"'),
    );
    expect(passwordButton).toContain("captchaBlocked");
  });

  it("shows the challenge before the first attempt and spends each token once", () => {
    expect(source).toContain("useState(AUTH_TURNSTILE_ENABLED)");
    expect(source).not.toContain("setCaptchaRequired(false)");
    const sends = source.match(/await (sendAuthOtp|signInWithSession)\([^;]*captchaToken[^;]*\);/g) ?? [];
    expect(sends.length).toBeGreaterThanOrEqual(5);
    for (const send of sends) {
      const after = source.slice(source.indexOf(send) + send.length, source.indexOf(send) + send.length + 60);
      expect(after).toContain("consumeCaptcha()");
    }
  });
});
