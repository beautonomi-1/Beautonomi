import React from "react";
import { fireEvent, render, waitFor } from "@testing-library/react-native";

const mockGet = jest.fn();
const mockUseAuth = jest.fn();

jest.mock("@/lib/api-client", () => ({
  api: { get: (...args: unknown[]) => mockGet(...args) },
}));
jest.mock("@/providers/AuthProvider", () => ({ useAuth: () => mockUseAuth() }));
jest.mock("@beautonomi/i18n", () => ({
  initI18n: jest.fn(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock("@/config/public-env", () => ({
  APP_URL: "https://example.com",
  getBackendUrl: () => "https://example.com",
  isScreenshotMode: () => false,
}));
jest.mock("@/lib/sentry", () => ({
  authFlowBreadcrumb: jest.fn(),
  captureAuthMessage: jest.fn(),
  isSentryEnabled: () => false,
  setAuthFlowTags: jest.fn(),
  setAuthGateContext: jest.fn(),
}));
jest.mock("@/lib/active-provider-api-hint", () => ({ persistActiveProviderOrgHint: jest.fn() }));
jest.mock("@/components/GateLoadingScreen", () => ({ GateLoadingScreen: () => null }));
jest.mock("@/components/WrongAppScreen", () => ({ WrongAppScreen: () => null }));
jest.mock("expo-router", () => {
  const { Text } = jest.requireActual("react-native");
  return { Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text> };
});

import Index from "../../app/index";
import { clearPortalCache, setCachedPortal } from "@/lib/portal-cache";

const WIZARD = "/(app)/onboarding/wizard";
const HUB = "/(app)/onboarding";
const MEMBERSHIP = "provider.mobile.screens.appIndex.membershipFailed";

let portal: { portal: string; provider_id: string | null };
let profileStatus: number;
const profileCalls = () =>
  mockGet.mock.calls.filter(([url]) => url === "/api/provider/profile").length;

function signIn(userId: string) {
  mockUseAuth.mockReturnValue({
    session: { user: { id: userId } },
    loading: false,
    signOut: jest.fn(async () => undefined),
  });
}

describe("provider app index gate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPortalCache();
    signIn("u1");
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/me/portal") return { data: portal };
      if (url === "/api/provider/profile") {
        return { data: null, error: { status: profileStatus, message: "x" } };
      }
      return { data: { isComplete: true } };
    });
  });

  it("sends a new signup straight to the wizard on the expected 403", async () => {
    portal = { portal: "customer", provider_id: null };
    profileStatus = 403;
    const screen = render(<Index />);
    await waitFor(() => expect(screen.getByTestId("redirect").props.children).toBe(WIZARD));
    expect(profileCalls()).toBe(1);
  });

  it("sends a draft or suspended owner to the hub, not the wizard", async () => {
    portal = { portal: "provider_onboarding", provider_id: "prov-1" };
    profileStatus = 404;
    const screen = render(<Index />);
    await waitFor(() => expect(screen.getByTestId("redirect").props.children).toBe(HUB));
  });

  it("uses the cached provider id when the portal call is skipped", async () => {
    setCachedPortal("u1", "provider_onboarding", "prov-1");
    profileStatus = 404;
    const screen = render(<Index />);
    await waitFor(() => expect(screen.getByTestId("redirect").props.children).toBe(HUB));
    expect(mockGet).not.toHaveBeenCalledWith("/api/me/portal");
  });

  it("shows the membership screen to joined staff, whose own-business button opens the wizard", async () => {
    portal = { portal: "provider", provider_id: "workplace-1" };
    profileStatus = 404;
    const screen = render(<Index />);
    await waitFor(() => expect(screen.getByText(MEMBERSHIP)).toBeTruthy());

    fireEvent.press(screen.getByText("provider.mobile.screens.appIndex.startOwnBusiness"));
    await waitFor(() => expect(screen.getByTestId("redirect").props.children).toBe(WIZARD));
    await waitFor(() => expect(profileCalls()).toBe(2));
    expect(screen.getByTestId("redirect").props.children).toBe(WIZARD);
  });

  it("does not reuse the previous account's provider id after a user switch", async () => {
    portal = { portal: "provider_onboarding", provider_id: "prov-1" };
    profileStatus = 404;
    const screen = render(<Index />);
    await waitFor(() => expect(screen.getByTestId("redirect").props.children).toBe(HUB));

    signIn("u2");
    portal = { portal: "customer", provider_id: null };
    screen.rerender(<Index />);
    await waitFor(() => expect(screen.getByTestId("redirect").props.children).toBe(WIZARD));
  });
});
