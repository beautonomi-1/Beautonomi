import { act, renderHook } from "@testing-library/react-native";

jest.mock("react-native-webview", () => ({ WebView: () => null }));
jest.mock("@/config/public-env", () => ({
  APP_URL: "https://www.beautonomi.co.za",
  TURNSTILE_SITE_KEY: "0x4AAAA-site-key",
}));
jest.mock("@/lib/config-bundle", () => ({
  fetchConfigBundle: jest.fn(async () => ({ captcha: { turnstile_site_key: "0x4AAAA-site-key" } })),
  getCachedConfigBundle: jest.fn(() => null),
}));

import { useAuthCaptcha } from "@/components/auth/AuthTurnstile";
import { captchaAuthOption } from "@/lib/auth/supabase-captcha";

describe("useAuthCaptcha", () => {
  it("shows the challenge before the first attempt when a site key is configured", () => {
    const { result } = renderHook(() => useAuthCaptcha());
    expect(result.current.required).toBe(true);
    expect(result.current.blocked).toBe(true);
  });

  it("blocks submit until Turnstile returns a token", () => {
    const { result } = renderHook(() => useAuthCaptcha());
    let blocked = false;
    act(() => {
      blocked = result.current.guard();
    });
    expect(blocked).toBe(true);
    expect(result.current.token).toBeUndefined();
  });

  it("flags a premature submit, then unblocks once Turnstile returns a token", () => {
    const { result } = renderHook(() => useAuthCaptcha());
    let blocked = false;
    act(() => {
      blocked = result.current.guard();
    });
    expect(blocked).toBe(true);
    expect(result.current.prompted).toBe(true);
    act(() => result.current.setToken("tok"));
    expect(result.current.blocked).toBe(false);
    expect(result.current.prompted).toBe(false);
    expect(result.current.guard()).toBe(false);
  });

  it("spends the single-use token after each request and remounts the widget", () => {
    const { result } = renderHook(() => useAuthCaptcha());
    act(() => result.current.setToken("tok"));
    const key = result.current.resetKey;
    act(() => result.current.note());
    expect(result.current.token).toBeUndefined();
    expect(result.current.resetKey).toBe(key + 1);
    expect(result.current.blocked).toBe(true);
  });

  it("treats a Turnstile expiry/error message as no token", () => {
    const { result } = renderHook(() => useAuthCaptcha());
    act(() => result.current.setToken("tok"));
    act(() => result.current.setToken(undefined));
    expect(result.current.blocked).toBe(true);
  });
});

describe("captchaAuthOption", () => {
  it("omits empty tokens and trims real ones", () => {
    expect(captchaAuthOption(undefined)).toEqual({});
    expect(captchaAuthOption("  ")).toEqual({});
    expect(captchaAuthOption(" tok ")).toEqual({ captchaToken: "tok" });
  });
});
