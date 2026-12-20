import { render, waitFor } from "@testing-library/react-native";

const webViewProps: Array<Record<string, unknown>> = [];

jest.mock("react-native-webview", () => ({
  WebView: (props: Record<string, unknown>) => {
    webViewProps.push(props);
    return null;
  },
}));
jest.mock("@/config/public-env", () => ({
  APP_URL: "https://staging.beautonomi.com",
  TURNSTILE_SITE_KEY: "0x4AAAA-site-key",
}));
jest.mock("@/lib/sentry", () => ({
  captureError: jest.fn(),
}));
jest.mock("@/lib/config-bundle", () => ({
  fetchConfigBundle: jest.fn(async () => ({ captcha: { turnstile_site_key: "0x4AAAA-site-key" } })),
  getCachedConfigBundle: jest.fn(() => null),
}));

import { AuthTurnstile, turnstileBaseUrl, turnstileHtml } from "@/components/auth/AuthTurnstile";

describe("AuthTurnstile native WebView", () => {
  beforeEach(() => {
    webViewProps.length = 0;
  });

  it("loads Turnstile from the allowlisted production hostname on iOS and Android", async () => {
    render(<AuthTurnstile resetKey={0} onToken={() => undefined} />);
    await waitFor(() => {
      expect(webViewProps.length).toBeGreaterThan(0);
    });
    const props = webViewProps[webViewProps.length - 1];
    const source = props.source as { html: string; baseUrl: string };
    expect(source.baseUrl).toBe("https://www.beautonomi.co.za");
    expect(turnstileBaseUrl()).toBe("https://www.beautonomi.co.za");
    expect(source.html).toContain("render=explicit");
    expect(source.html).toContain("onTurnstileLoad");
    expect(source.html).toContain("0x4AAAA-site-key");
    expect(props.javaScriptEnabled).toBe(true);
    expect(props.domStorageEnabled).toBe(true);
    expect(props.thirdPartyCookiesEnabled).toBe(true);
    expect(props.sharedCookiesEnabled).toBe(true);
    expect(props.allowsInlineMediaPlayback).toBe(true);
    expect(props.mediaPlaybackRequiresUserAction).toBe(false);
    expect(props.nestedScrollEnabled).toBe(true);
    expect(props.androidLayerType).toBe("hardware");
    expect(props.originWhitelist).toEqual(
      expect.arrayContaining(["about:blank", "about:srcdoc", "https://challenges.cloudflare.com"]),
    );
  });

  it("escapes the site key inside the widget HTML", () => {
    expect(turnstileHtml('abc"def')).toContain('sitekey:"abc\\"def"');
  });
});
