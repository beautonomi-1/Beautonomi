import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

let query = "";
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(query) }));
vi.mock("@/components/payments/NativeAppCheckoutBounce", () => ({ NativeAppCheckoutBounce: () => null }));

import CancelledPage from "../page";

function returnLink() {
  const { container } = render(<CancelledPage />);
  const link = container.querySelector<HTMLAnchorElement>('a[href^="/book/continue"]');
  return new URL(link?.getAttribute("href") ?? "", "http://localhost");
}

describe("checkout cancelled page", () => {
  it("keeps the hold, reschedule and embed values on the way back", () => {
    query = "hold_id=h1&reschedule_booking_id=b0&embed=1";
    expect(Object.fromEntries(returnLink().searchParams)).toEqual({
      hold_id: "h1",
      reschedule_booking_id: "b0",
      embed: "1",
    });
  });

  it("does not add empty values", () => {
    query = "hold_id=h1";
    expect(Object.fromEntries(returnLink().searchParams)).toEqual({ hold_id: "h1" });
  });
});
