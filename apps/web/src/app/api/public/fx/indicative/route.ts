import { NextRequest } from "next/server";
import { successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { resolveReportingRate } from "@/lib/fx/resolve-reporting-rate";
import { passesIngestSanity } from "@/lib/fx/fx-rate-sanity";
import {
  extendedCrossRate,
  fetchExtendedUsdLatestCached,
} from "@/lib/fx/extended-reference-rate";
import { normalizeCurrencyCode } from "@beautonomi/utils";

/**
 * GET /api/public/fx/indicative?from=USD&to=ZAR
 * Indicative display conversion only — charge currency at checkout is unchanged.
 */
export async function GET(request: NextRequest) {
  try {
    const from = normalizeCurrencyCode(request.nextUrl.searchParams.get("from") || "ZAR");
    const to = normalizeCurrencyCode(request.nextUrl.searchParams.get("to") || "ZAR");

    if (from === to) {
      return successResponse({
        from,
        to,
        rate: 1,
        source: "identity",
        indicative: true,
        label: "≈",
      });
    }

    let resolved: Awaited<ReturnType<typeof resolveReportingRate>>;
    try {
      resolved = await resolveReportingRate({ base: from, quote: to });
    } catch {
      // A missing ledger must not hide the display rate.
      resolved = { base: from, quote: to, at: "", rate: null, source: "legacy_fx_rates" };
    }
    if (resolved.rate == null) {
      // Display only. Empty reference tables must not blank browse prices.
      // This rate is never written to the ledger or used to charge.
      const live = await fetchExtendedUsdLatestCached();
      const liveRate = live ? extendedCrossRate(live.rates, from, to) : null;
      if (live && liveRate != null && passesIngestSanity(from, to, liveRate)) {
        return successResponse({
          from,
          to,
          rate: liveRate,
          rateDate: live.rateDate,
          source: live.source,
          indicative: true,
          ready: true,
          label: "≈",
        });
      }
      return successResponse({
        from,
        to,
        rate: null,
        source: resolved.source,
        indicative: true,
        ready: false,
      });
    }

    return successResponse({
      from,
      to,
      rate: resolved.rate,
      rateDate: resolved.rateDate,
      source: resolved.source,
      indicative: true,
      ready: true,
      label: "≈",
    });
  } catch (error) {
    return handleApiError(error, "Failed to resolve indicative FX rate");
  }
}
