import { describe, it, expect, vi } from "vitest";
import { resolveDefaultSalonLocationId } from "../resolve-default-salon-location";

function mockSupabase(rows: { id: string; is_primary?: boolean }[]) {
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
  };
  const secondOrder = vi.fn().mockResolvedValue({ data: rows });
  chain.order.mockImplementation(() => {
    if (chain.order.mock.calls.length >= 2) {
      return { data: rows };
    }
    return chain;
  });
  // Simpler: return resolved data on final await pattern
  const supabase = {
    from: vi.fn(() => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            eq: () => ({
              order: () => ({
                order: async () => ({ data: rows }),
              }),
            }),
          }),
        }),
      }),
    })),
  };
  return supabase as unknown as Parameters<typeof resolveDefaultSalonLocationId>[0];
}

describe("resolveDefaultSalonLocationId", () => {
  it("returns primary salon id", async () => {
    const id = await resolveDefaultSalonLocationId(
      mockSupabase([
        { id: "primary", is_primary: true },
        { id: "secondary", is_primary: false },
      ]),
      "provider-1",
    );
    expect(id).toBe("primary");
  });

  it("returns null when no salon rows", async () => {
    const id = await resolveDefaultSalonLocationId(mockSupabase([]), "provider-1");
    expect(id).toBeNull();
  });
});