import { afterEach, describe, expect, it } from "vitest";
import { publicCaptchaConfig } from "../public-captcha-config";

const ORIGINAL_SITE = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
const ORIGINAL_SECRET = process.env.TURNSTILE_SECRET_KEY;
const ORIGINAL_HCAPTCHA = process.env.HCAPTCHA_SECRET_KEY;

afterEach(() => {
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = ORIGINAL_SITE;
  process.env.TURNSTILE_SECRET_KEY = ORIGINAL_SECRET;
  process.env.HCAPTCHA_SECRET_KEY = ORIGINAL_HCAPTCHA;
});

describe("publicCaptchaConfig", () => {
  it("exposes the public site key and never the secret", () => {
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = " 0x4AAAA-site ";
    process.env.TURNSTILE_SECRET_KEY = "turnstile-secret";
    delete process.env.HCAPTCHA_SECRET_KEY;
    expect(publicCaptchaConfig()).toEqual({
      required: true,
      provider: "turnstile",
      turnstile_site_key: "0x4AAAA-site",
    });
    expect(JSON.stringify(publicCaptchaConfig())).not.toContain("turnstile-secret");
  });

  it("marks captcha required when only the secret is configured", () => {
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    process.env.TURNSTILE_SECRET_KEY = "turnstile-secret";
    expect(publicCaptchaConfig().required).toBe(true);
    expect(publicCaptchaConfig().turnstile_site_key).toBeNull();
  });
});
