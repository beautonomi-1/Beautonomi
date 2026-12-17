import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/fx/resolve-reporting-rate", () => ({
  resolveReportingRate: vi.fn(),
}));

import { GET } from "../route";
import { resolveReportingRate } from "@/lib/fx/resolve-reporting-rate";
import { clearExtendedUsdCache } from "@/lib/fx/extended-reference-rate";

const mockedResolve = vi.mocked(resolveReportingRate);

describe("GET /api/public/fx/indicative", () => {
  beforeEach(() => {
    clearExtendedUsdCache();
    mockedResolve.mockReset();
    vi.unstubAllGlobals();
  });

  it("converts with the live USD table when the ledger has no rate", async () => {
    mockedResolve.mockResolvedValue({
      base: "ZAR",
      quote: "USD",
      at: "2026-12-17",
      rate: null,
      source: "legacy_fx_rates",
    });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        result: "success",
        base_code: "USD",
        time_last_update_unix: 1765929600,
        rates: { ZAR: 17.697223, EUR: 0.935267 },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(new NextRequest("http://localhost/api/public/fx/indicative?from=ZAR&to=USD"));
    const body = await res.json();

    expect(body.data.ready).toBe(true);
    expect(body.data.indicative).toBe(true);
    expect(body.data.source).toBe("open_er_api");
    expect(body.data.rate).toBeCloseTo(1 / 17.697223, 8);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses the live table when the ledger lookup throws", async () => {
    mockedResolve.mockRejectedValue(new Error("Supabase admin client not configured"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          result: "success",
          base_code: "USD",
          time_last_update_unix: 1765929600,
          rates: { ZAR: 17.697223 },
        }),
      })),
    );

    const res = await GET(new NextRequest("http://localhost/api/public/fx/indicative?from=ZAR&to=USD"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.ready).toBe(true);
    expect(body.data.rate).toBeCloseTo(1 / 17.697223, 8);
  });

  it("keeps a ledger rate and does not call the public FX host", async () => {
    mockedResolve.mockResolvedValue({
      base: "USD",
      quote: "ZAR",
      at: "2026-12-17",
      rate: 18,
      source: "manual",
      rateDate: "2026-12-17",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET(new NextRequest("http://localhost/api/public/fx/indicative?from=USD&to=ZAR"));
    const body = await res.json();

    expect(body.data.rate).toBe(18);
    expect(body.data.source).toBe("manual");
    expect(body.data.ready).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
