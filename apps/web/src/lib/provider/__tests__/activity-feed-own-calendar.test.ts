import { describe, expect, it } from "vitest";
import { buildProviderActivityFeed } from "../build-provider-activity-feed";

/** Chain that records filters and resolves empty rows, including paged service lines. */
function queryChain(filters: string[]) {
  const chain: Record<string, unknown> = {};
  const record = (name: string, args: unknown[]) => {
    filters.push(`${name}:${String(args[0] ?? "")}=${String(args[1] ?? "")}`);
    return chain;
  };
  for (const name of ["select", "in", "gte", "not", "or", "order", "limit", "is", "neq"]) {
    chain[name] = (...args: unknown[]) => record(name, args);
  }
  chain.eq = (col: string, value: unknown) => {
    filters.push(`eq:${col}=${String(value)}`);
    return chain;
  };
  chain.range = () => Promise.resolve({ data: [], error: null });
  chain.then = (resolve: (value: { data: unknown[]; error: null }) => void) => {
    resolve({ data: [], error: null });
  };
  return chain;
}

describe("buildProviderActivityFeed own calendar", () => {
  it("loads that person's appointments without throwing", async () => {
    const filters: string[] = [];
    const admin = { from: () => queryChain(filters) };
    const payload = await buildProviderActivityFeed(admin as never, "provider-1", {
      timezone: "Africa/Johannesburg",
      staffId: "staff-1",
      limit: 5,
    });
    expect(payload.activities).toEqual([]);
    expect(filters).toContain("eq:staff_id=staff-1");
    expect(filters).toContain("eq:bookings.staff_id=staff-1");
  });
});
