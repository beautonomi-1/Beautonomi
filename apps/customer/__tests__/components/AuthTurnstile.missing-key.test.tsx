import { render, waitFor } from "@testing-library/react-native";

jest.mock("react-native-webview", () => ({ WebView: () => null }));
jest.mock("@/config/public-env", () => ({
  APP_URL: "https://www.beautonomi.co.za",
  TURNSTILE_SITE_KEY: "",
}));
jest.mock("@/lib/sentry", () => ({
  captureError: jest.fn(),
}));
jest.mock("@/lib/config-bundle", () => ({
  fetchConfigBundle: jest.fn(async () => ({ captcha: { turnstile_site_key: null } })),
  getCachedConfigBundle: jest.fn(() => null),
}));

import { AuthTurnstile } from "@/components/auth/AuthTurnstile";
import { captureError } from "@/lib/sentry";

describe("AuthTurnstile missing site key", () => {
  it("shows the unavailable security-check message and reports the misconfiguration", async () => {
    const { getByText } = render(
      <AuthTurnstile resetKey={0} onToken={() => undefined} />,
    );
    await waitFor(() => {
      expect(
        getByText("Sign-in security check is unavailable in this app version. Please update the app."),
      ).toBeTruthy();
    });
    expect(captureError).toHaveBeenCalled();
  });
});
