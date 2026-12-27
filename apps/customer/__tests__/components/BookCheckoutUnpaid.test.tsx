/**
 * The checkout screen for a booking that exists but is not paid.
 * Renders the real screen; only the network, browser, router and providers are mocked.
 */
import React from "react";
import { Alert } from "react-native";
import { act, fireEvent, render, waitFor } from "@testing-library/react-native";
import BookCheckoutScreen from "../../app/(app)/book-checkout";

const mockReplace = jest.fn();
const mockGet = jest.fn();
const mockPost = jest.fn();
const mockWaitForCheckout = jest.fn();
const mockVerify = jest.fn();
const mockPoll = jest.fn();
const mockParams = { hold_id: "hold-1", slug: "salon" };
const mockAuth = { user: { id: "user-1" }, loading: false, refreshSession: jest.fn() };

jest.mock("expo-router", () => ({
  router: { replace: (...a: unknown[]) => mockReplace(...a), push: jest.fn(), back: jest.fn() },
  useRouter: () => ({ replace: mockReplace, push: jest.fn(), back: jest.fn() }),
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (cb: () => void) => require("react").useEffect(cb, [cb]),
  usePathname: () => "/book-checkout",
  Stack: { Screen: () => null },
}));
jest.mock("@/lib/api-client", () => ({
  api: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(async () => ({ data: null })),
    delete: jest.fn(async () => ({ data: null })),
  },
  getAccessToken: jest.fn(async () => "token"),
}));
jest.mock("@/providers/AuthProvider", () => ({ useAuth: () => mockAuth }));
jest.mock("@/providers/ConfigBundleProvider", () => ({
  useConfigBundle: () => ({ bundle: null, loading: false }),
  useFeatureFlag: () => ({ enabled: false }),
  useModuleConfig: () => null,
}));
jest.mock("@/hooks/useInAppPaystackCheckout", () => ({
  useInAppPaystackCheckout: () => ({
    waitForCheckout: (...args: unknown[]) => mockWaitForCheckout(...args),
    modal: null,
  }),
}));
jest.mock("@/hooks/useScreenTracking", () => ({ useScreenTracking: jest.fn() }));
jest.mock("@/hooks/useSavedCards", () => ({
  useSavedCards: () => ({ cards: [], loading: false, refresh: jest.fn(), refreshCards: jest.fn() }),
}));
jest.mock("@/features/gift-cards/useOwnedGiftCards", () => ({
  useOwnedGiftCards: () => ({ cards: [], giftCards: [], loading: false, refresh: jest.fn() }),
}));
jest.mock("@/hooks/usePaystackPayment", () => ({
  pollBookingPaymentSettled: (...a: unknown[]) => mockPoll(...a),
}));
jest.mock("@/lib/payments/verifyPaystackWithRetry", () => ({
  verifyPaystackWithRetry: (...a: unknown[]) => mockVerify(...a),
}));
jest.mock("@/lib/payments/waitForModalDismiss", () => ({ waitForModalDismiss: async () => {} }));
jest.mock("@/lib/analytics", () => ({
  trackCheckoutStarted: jest.fn(),
  trackBookingConfirmed: jest.fn(),
  trackPaymentSuccess: jest.fn(),
}));
jest.mock("@/lib/analytics-rn", () => ({ getAnalyticsClient: () => null }));
jest.mock("@/lib/haptics", () => ({
  haptic: new Proxy({}, { get: () => () => {} }),
}));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
jest.mock("react-native-safe-area-context", () => ({
  ...jest.requireActual("react-native-safe-area-context"),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock("react-native-keyboard-controller", () => require("react-native-keyboard-controller/jest"));
jest.mock("expo-linking", () => ({
  createURL: (path: string) => `beautonomi://${path}`,
}));

const resume = {
  booking_id: "booking-1",
  booking_number: "B-1",
  currency: "ZAR",
  services: [
    { offering_id: "s1", title: "Knotless braids", staff_id: null, staff_name: "Thandi", guest_name: null, duration_minutes: 90, price: 450 },
  ],
  addons: [{ id: "a1", title: "Hair wash", quantity: 1, price: 80, duration_minutes: 15 }],
  products: [],
  group: null,
  special_requests: null,
  house_call_instructions: null,
  payment_option: "full",
  totals: {
    travel_fee: 0, service_fee: 0, tax: 0, tax_inclusive: true, tip: 0, discount: 0, total: 530,
    wallet_applied: 0, gift_card_applied: 0, reschedule_credit_applied: 0, amount_due_now: 530, remaining_later: 0,
  },
};
const unpaidHold = {
  hold_id: "hold-1",
  hold_status: "consumed",
  checkout_resumable: true,
  booking_id: "booking-1",
  provider_id: "provider-1",
  provider_name: "Resume Salon",
  provider_timezone: "Africa/Johannesburg",
  booking_services_snapshot: [{ offering_id: "s1", service_name: "Knotless braids", price: 450, duration_minutes: 90 }],
  start_at: "2027-03-01T08:00:00Z",
  end_at: "2027-03-01T09:30:00Z",
  location_type: "at_salon",
  resume,
};

let holdReply: () => unknown;
let abandonReply: unknown;
let alertSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  holdReply = () => ({ data: unpaidHold });
  abandonReply = { data: { action: "released", booking_id: "booking-1" } };
  mockGet.mockImplementation(async (url: string) =>
    url.startsWith("/api/public/booking-holds/") ? holdReply() : { data: null },
  );
  mockPost.mockImplementation(async (url: string) => {
    if (url.endsWith("/resume-checkout")) {
      return { data: { booking_id: "booking-1", payment_url: "https://checkout.paystack.com/x", payment_reference: "ref-2" } };
    }
    if (url.endsWith("/abandon-checkout")) return abandonReply;
    return { data: null };
  });
  mockVerify.mockResolvedValue({ status: "abandoned", data: null });
  mockPoll.mockResolvedValue(false);
});

const posts = (suffix: string) => mockPost.mock.calls.filter(([url]) => String(url).endsWith(suffix)).length;

async function openReview() {
  const screen = render(<BookCheckoutScreen />);
  // The first render also loads the screen's lazy imports.
  await waitFor(() => screen.getByTestId("unpaid-pay"), { timeout: 15_000 });
  return screen;
}

async function release() {
  const screen = await openReview();
  fireEvent.press(screen.getByTestId("unpaid-change"));
  await act(async () => fireEvent.press(screen.getByTestId("unpaid-release")));
  return screen;
}

describe("book-checkout with an unpaid booking", () => {
  it("shows what the booking owes, not the editable checkout", async () => {
    const screen = await openReview();
    screen.getByText("Knotless braids");
    screen.getByText("Hair wash");
    expect(screen.getByTestId("unpaid-pay")).toHaveTextContent(/530/);
    expect(posts("/consume")).toBe(0);
  });

  it("keeps the review and allows another attempt when payment is cancelled again", async () => {
    mockWaitForCheckout.mockResolvedValue({ outcome: "cancel" });
    const screen = await openReview();
    for (const attempt of [1, 2]) {
      await act(async () => fireEvent.press(screen.getByTestId("unpaid-pay")));
      await waitFor(() => expect(posts("/resume-checkout")).toBe(attempt));
      await waitFor(() => expect(screen.getByTestId("unpaid-pay")).toBeEnabled());
    }
    expect(mockWaitForCheckout).toHaveBeenCalledTimes(2);
    expect(posts("/consume")).toBe(0);
    expect(posts("/abandon-checkout")).toBe(0);
  });

  it("leaves the review once the payment is confirmed", async () => {
    mockWaitForCheckout.mockResolvedValue({ outcome: "closed" });
    mockVerify.mockResolvedValue({ status: "success", data: null });
    const screen = await openReview();
    await act(async () => fireEvent.press(screen.getByTestId("unpaid-pay")));
    await waitFor(() => expect(screen.queryByTestId("unpaid-pay")).toBeNull());
    expect(mockVerify).toHaveBeenCalledWith("ref-2", expect.anything());
  });

  it("asks before leaving, and staying changes nothing", async () => {
    const screen = await openReview();
    fireEvent.press(screen.getByTestId("unpaid-back"));
    fireEvent.press(screen.getByTestId("unpaid-stay"));
    screen.getByTestId("unpaid-pay");
    expect(posts("/abandon-checkout")).toBe(0);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it("released: goes back to the calendar with the cart and without the hold", async () => {
    await release();
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    const target = mockReplace.mock.calls[0][0];
    expect(target.pathname).toBe("/(app)/book");
    expect(target.params).toMatchObject({ slug: "salon", step: "date", service_ids: "s1", addons: "a1" });
    expect(target.params).not.toHaveProperty("hold_id");
  });

  it("settled: opens the paid booking", async () => {
    abandonReply = { data: { action: "settled", booking_id: "booking-1" } };
    await release();
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith({ pathname: "/(app)/booking-detail", params: { id: "booking-1" } }),
    );
  });

  it("in progress: keeps the booking and says why", async () => {
    abandonReply = { data: { action: "in_progress", booking_id: "booking-1" } };
    const screen = await release();
    await waitFor(() => screen.getByText(/still being processed/i));
    expect(mockReplace).not.toHaveBeenCalled();
    expect(screen.getByTestId("unpaid-pay")).toBeEnabled();
  });

  it("a failed cancel keeps the booking and shows the error", async () => {
    abandonReply = { data: null, error: { message: "Gateway unreachable", status: 503 } };
    const screen = await release();
    await waitFor(() => screen.getByRole("alert"));
    expect(mockReplace).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });
});
