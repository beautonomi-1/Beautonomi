import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let currentParams = new URLSearchParams();
const mockGet = vi.fn();
const mockRouter = { push: vi.fn() };
const mockBundle = { bundle: { meta: { env: "production" } } };

vi.mock("next/navigation", () => ({
  usePathname: () => "/provider/settings/verification",
  useRouter: () => mockRouter,
  useSearchParams: () => currentParams,
}));
vi.mock("@/providers/ConfigBundleProvider", () => ({ useConfigBundle: () => mockBundle }));
vi.mock("@/lib/http/fetcher", () => ({
  fetcher: { get: (...args: unknown[]) => mockGet(...args), post: vi.fn() },
}));
vi.mock("@/components/provider/SettingsDetailLayout", () => ({
  SettingsDetailLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/identity-verification/IdentityVerificationPanel", () => ({
  IdentityVerificationPanel: () => null,
}));
vi.mock("@/components/provider-verification/ProviderVerificationHub", () => ({
  ProviderVerificationHub: () => <div data-testid="hub" />,
}));

import VerificationPageRoute from "../page";

function status(isComplete: boolean) {
  return {
    data: {
      status: isComplete ? "approved" : "in_progress",
      didit_available: true,
      payee_entity: { entity_type: "company" },
      verification_plan: { is_complete: isComplete, steps: [], required_steps: [], optional_steps: [] },
    },
  };
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("provider verification page after a Didit return", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockGet.mockResolvedValue(status(false));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps polling uncached after the return params are stripped, then stops when complete", async () => {
    currentParams = new URLSearchParams("verificationSessionId=abc&status=In+Review");
    const view = render(<VerificationPageRoute />);
    await advance(0);

    currentParams = new URLSearchParams();
    view.rerender(<VerificationPageRoute />);
    await advance(0);
    const beforePoll = mockGet.mock.calls.length;

    await advance(8_000);
    expect(mockGet.mock.calls.length).toBe(beforePoll + 2);
    expect(mockGet.mock.lastCall?.[0]).toContain("reconcile=1");
    expect(mockGet.mock.lastCall?.[1]).toEqual({ staleTimeMs: 0 });

    mockGet.mockResolvedValue(status(true));
    await advance(4_000);
    const whenComplete = mockGet.mock.calls.length;
    await advance(20_000);
    expect(mockGet.mock.calls.length).toBe(whenComplete);
  });

  it("does not poll on a normal visit", async () => {
    currentParams = new URLSearchParams();
    render(<VerificationPageRoute />);
    await advance(0);
    const initial = mockGet.mock.calls.length;
    await advance(20_000);
    expect(mockGet.mock.calls.length).toBe(initial);
  });
});
