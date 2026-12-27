import { describe, expect, it, vi } from "vitest";
import {
  normalizeGroupClientRequestId,
  resolveGroupBookingCreateByClientRequestId,
} from "@/lib/bookings/group-booking-create-idempotency";

const PROVIDER_ID = "44444444-4444-4444-8444-444444444444";
const GROUP_ID = "33333333-3333-4333-8333-333333333333";
const KEY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("group-booking-create-idempotency", () => {
  it("normalizes valid UUIDs", () => {
    expect(normalizeGroupClientRequestId(KEY)).toBe(KEY.toLowerCase());
    expect(normalizeGroupClientRequestId("not-a-uuid")).toBeNull();
  });

  it("returns deduped success when children match participant count", async () => {
    const admin = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "group_bookings") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: GROUP_ID,
                ref_number: "GB-1",
                scheduled_at: "2026-06-01T10:00:00.000Z",
                status: "confirmed",
                created_at: new Date().toISOString(),
              },
              error: null,
            }),
          };
        }
        if (table === "bookings") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnThis(),
              not: vi.fn().mockResolvedValue({ count: 2, error: null }),
            }),
          };
        }
        throw new Error(`unexpected ${table}`);
      }),
    };

    const res = await resolveGroupBookingCreateByClientRequestId(
      admin as never,
      PROVIDER_ID,
      KEY,
      2,
    );
    expect(res?.status).toBe(200);
  });

  it("returns null when the client_request_id column is missing so create can continue", async () => {
    const admin = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "42703", message: "column client_request_id does not exist" },
        }),
      }),
    };
    const res = await resolveGroupBookingCreateByClientRequestId(
      admin as never,
      PROVIDER_ID,
      KEY,
      1,
    );
    expect(res).toBeNull();
  });

  it("returns in-progress when the group exists with no children yet", async () => {
    const admin = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "group_bookings") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: GROUP_ID,
                ref_number: "GB-1",
                scheduled_at: "2026-06-01T10:00:00.000Z",
                status: "confirmed",
                created_at: new Date().toISOString(),
              },
              error: null,
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnThis(),
            not: vi.fn().mockResolvedValue({ count: 0, error: null }),
          }),
        };
      }),
    };
    const res = await resolveGroupBookingCreateByClientRequestId(
      admin as never,
      PROVIDER_ID,
      KEY,
      2,
    );
    expect(res?.status).toBe(409);
  });
});