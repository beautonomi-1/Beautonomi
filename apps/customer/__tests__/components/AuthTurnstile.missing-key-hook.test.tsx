import { act, renderHook, waitFor } from "@testing-library/react-native";

jest.mock("react-native-webview", () => ({ WebView: () => null }));
jest.mock("@/config/public-env", () => ({
  APP_URL: "https://www.beautonomi.co.za",
  TURNSTILE_SITE_KEY: "",
}));
jest.mock("@/lib/config-bundle", () => ({
  fetchConfigBundle: jest.fn(async () => ({ captcha: { turnstile_site_key: null } })),
  getCachedConfigBundle: jest.fn(() => null),
}));

import { useAuthCaptcha } from "@/components/auth/AuthTurnstile";

describe("useAuthCaptcha without a baked-in site key", () => {
  it("still requires captcha and blocks tokenless submits", async () => {
    const { result } = renderHook(() => useAuthCaptcha());
    expect(result.current.required).toBe(true);
    expect(result.current.blocked).toBe(true);
    await waitFor(() => {
      expect(result.current.siteKeyLoading).toBe(false);
    });
    expect(result.current.configurationBlocked).toBe(true);
    let blocked = false;
    act(() => {
      blocked = result.current.guard();
    });
    expect(blocked).toBe(true);
  });
});
