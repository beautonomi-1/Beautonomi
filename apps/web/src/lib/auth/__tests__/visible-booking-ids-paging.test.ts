import { describe, expect, it } from "vitest";
import { visibleBookingIdsForStaff } from "../calendar-scope";

describe("visibleBookingIdsForStaff", () => {
  it("loads every page instead of stopping at 1000", async () => {
    const headerRanges: number[] = [];
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({ id: `id-${i}` }));
    const secondPage = [{ id: "id-1000" }];

    const chain = (table: string) => {
      const api: Record<string, unknown> = {};
      const self = () => api;
      api.select = self;
      api.eq = self;
      api.order = self;
      api.gte = self;
      api.lte = self;
      api.range = (from: number) => {
        if (table === "bookings") {
          headerRanges.push(from);
          const data = from === 0 ? firstPage : secondPage;
          return Promise.resolve({ data, error: null });
        }
        return Promise.resolve({ data: [], error: null });
      };
      return api;
    };

    const ids = await visibleBookingIdsForStaff(
      { from: (table: string) => chain(table) } as never,
      "provider-1",
      "staff-1",
    );

    expect(headerRanges).toEqual([0, 1000]);
    expect(ids).toHaveLength(1001);
    expect(ids[1000]).toBe("id-1000");
  });
});
