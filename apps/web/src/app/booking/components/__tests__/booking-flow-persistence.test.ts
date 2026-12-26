import { describe, expect, it } from "vitest";
import { restoreBookingFlowFromStorage } from "../booking-flow-persistence";
import type { BookingState } from "../booking-flow";

function minimalState(holdId: string): BookingState {
  return {
    providerId: "p1",
    selectedServices: [],
    holdId,
    mode: "salon",
  } as BookingState;
}

describe("restoreBookingFlowFromStorage hold_id exception", () => {
  it("restores when hold_id matches even if flowKey differs", () => {
    const flowA = "slug:a|svc:1";
    const flowB = "slug:a|svc:2";
    const holdId = "hold-abc";
    const envelope = {
      state: minimalState(holdId),
      timestamp: Date.now(),
      flowKey: flowA,
      stepIndex: 6,
    };
    const storage = {
      getItem: (key: string) =>
        key === "booking_state" ? JSON.stringify(envelope) : null,
      setItem: () => {},
      removeItem: () => {},
    };
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
    try {
      const params = new URLSearchParams(`slug=a&hold_id=${holdId}`);
      const restored = restoreBookingFlowFromStorage(params, flowB);
      expect(restored?.state.holdId).toBe(holdId);
      expect(restored?.stepIndex).toBe(6);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true });
    }
  });

  it("does not restore a different hold", () => {
    const envelope = {
      state: minimalState("hold-old"),
      timestamp: Date.now(),
      flowKey: "same",
      stepIndex: 3,
    };
    const storage = {
      getItem: () => JSON.stringify(envelope),
      setItem: () => {},
      removeItem: () => {},
    };
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
    try {
      const params = new URLSearchParams("slug=a&hold_id=hold-new");
      const restored = restoreBookingFlowFromStorage(params, "same");
      expect(restored).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true });
    }
  });
});