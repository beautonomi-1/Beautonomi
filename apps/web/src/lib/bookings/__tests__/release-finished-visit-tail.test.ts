import { describe, expect, it } from "vitest";
import { releaseFinishedVisitTail } from "../release-finished-visit-tail";

function client(rows: Array<Record<string, string>>) {
  const updates: Array<Record<string, string>> = [];
  return {
    updates,
    from() {
      return {
        select: () => ({
          eq: async () => ({ data: rows, error: null }),
        }),
        update: (patch: Record<string, string>) => ({
          eq: async () => {
            updates.push(patch);
            return { error: null };
          },
        }),
      };
    },
  };
}

describe("releaseFinishedVisitTail", () => {
  it("keeps the time already used and frees the rest", async () => {
    const db = client([
      {
        id: "line-1",
        scheduled_start_at: "2026-11-30T08:00:00.000Z",
        scheduled_end_at: "2026-11-30T09:30:00.000Z",
      },
    ]);
    await releaseFinishedVisitTail(db as never, "booking-1", new Date("2026-11-30T08:40:00.000Z"));
    expect(db.updates).toEqual([
      { scheduled_end_at: "2026-11-30T08:40:00.000Z" },
      { scheduled_end_at: "2026-11-30T08:40:00.000Z" },
    ]);
  });

  it("leaves a visit that already finished on time unchanged", async () => {
    const db = client([
      {
        id: "line-1",
        scheduled_start_at: "2026-11-30T08:00:00.000Z",
        scheduled_end_at: "2026-11-30T08:30:00.000Z",
      },
    ]);
    await releaseFinishedVisitTail(db as never, "booking-1", new Date("2026-11-30T08:40:00.000Z"));
    expect(db.updates).toEqual([]);
  });
});
