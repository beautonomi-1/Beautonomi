import { NextResponse } from "next/server";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { checkPublicSearchSamplesRateLimit } from "@/lib/rate-limit/public-search-samples";
import { loadSearchSamples } from "@/lib/search/load-search-samples";
import { isUsableSampleCoordinate } from "@beautonomi/utils";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const tenantRes = await requirePublicTenant(request);
  if (tenantRes instanceof NextResponse) return tenantRes;
  const enabled = await isFeatureEnabledServer("search.natural_language", tenantRes.tenantId);
  if (!enabled) {
    return NextResponse.json({ data: { samples: [] }, error: null });
  }

  const rate = await checkPublicSearchSamplesRateLimit(request);
  if (rate) return rate;

  const { searchParams } = new URL(request.url);
  const locale = searchParams.get("locale") ?? "en";
  const surface = searchParams.get("surface") === "customer" ? "customer" : "web";
  const latRaw = searchParams.get("lat");
  const lngRaw = searchParams.get("lng");
  const lat = latRaw != null && latRaw !== "" ? Number(latRaw) : undefined;
  const lng = lngRaw != null && lngRaw !== "" ? Number(lngRaw) : undefined;
  const coordsOk = isUsableSampleCoordinate(lat, lng);

  const result = await loadSearchSamples({
    tenantId: tenantRes.tenantId,
    locale,
    lat: coordsOk ? lat : undefined,
    lng: coordsOk ? lng : undefined,
    surface,
  });

  return NextResponse.json({
    data: {
      samples: result.samples,
      source: result.source,
      locale,
    },
    error: null,
  });
}
