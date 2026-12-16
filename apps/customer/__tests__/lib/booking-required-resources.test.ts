import { requiredResourceIdsBeforeHold } from "@/lib/booking-required-resources";

describe("requiredResourceIdsBeforeHold", () => {
  it("does not call availability when the service has no rooms", async () => {
    const api = {
      get: jest.fn(async () => ({ data: [] })),
      post: jest.fn(),
    };
    const result = await requiredResourceIdsBeforeHold(api, {
      providerSlug: "salon",
      serviceIds: ["svc"],
      startAt: "2026-06-01T09:00:00.000Z",
      endAt: "2026-06-01T10:00:00.000Z",
    });
    expect(result).toEqual({ ok: true, resourceIds: [] });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("skips the hold gate when no resource is required", async () => {
    const api = {
      get: jest.fn(async () => ({ data: [{ id: "r1", is_required: false }] })),
      post: jest.fn(),
    };
    const result = await requiredResourceIdsBeforeHold(api, {
      providerSlug: "salon",
      serviceIds: ["svc"],
      startAt: "2026-06-01T09:00:00.000Z",
      endAt: "2026-06-01T10:00:00.000Z",
    });
    expect(result).toEqual({ ok: true, resourceIds: [] });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("blocks the hold when a required resource is taken", async () => {
    const api = {
      get: jest.fn(async () => ({ data: [{ id: "room", is_required: true }] })),
      post: jest.fn(async () => ({ data: { available: { room: false } } })),
    };
    const result = await requiredResourceIdsBeforeHold(api, {
      providerSlug: "salon",
      serviceIds: ["svc"],
      startAt: "2026-06-01T09:00:00.000Z",
      endAt: "2026-06-01T10:00:00.000Z",
    });
    expect(result).toEqual({ ok: false });
  });

  it("keeps the hold when the availability check cannot be reached", async () => {
    const api = {
      get: jest.fn(async () => ({ data: [{ id: "room", is_required: true }] })),
      post: jest.fn(async () => ({ data: null, error: "Request timed out" })),
    };
    const result = await requiredResourceIdsBeforeHold(api, {
      providerSlug: "salon",
      serviceIds: ["svc"],
      startAt: "2026-06-01T09:00:00.000Z",
      endAt: "2026-06-01T10:00:00.000Z",
    });
    expect(result).toEqual({ ok: true, resourceIds: ["room"] });
  });

  it("does not treat the customer's own booking as a conflict while rescheduling", async () => {
    const api = {
      get: jest.fn(async () => ({ data: [{ id: "room", is_required: true }] })),
      post: jest.fn(),
    };
    const result = await requiredResourceIdsBeforeHold(api, {
      providerSlug: "salon",
      serviceIds: ["svc"],
      startAt: "2026-06-01T09:00:00.000Z",
      endAt: "2026-06-01T10:00:00.000Z",
      rescheduleBookingId: "booking-1",
    });
    expect(result).toEqual({ ok: true, resourceIds: ["room"] });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("returns required ids when the slot can take them", async () => {
    const api = {
      get: jest.fn(async () => ({ data: [{ id: "room", is_required: true }] })),
      post: jest.fn(async () => ({ data: { available: { room: true } } })),
    };
    const result = await requiredResourceIdsBeforeHold(api, {
      providerSlug: "salon",
      serviceIds: ["svc"],
      startAt: "2026-06-01T09:00:00.000Z",
      endAt: "2026-06-01T10:00:00.000Z",
    });
    expect(result).toEqual({ ok: true, resourceIds: ["room"] });
  });
});