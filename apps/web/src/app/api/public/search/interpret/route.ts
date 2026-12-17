import { NextRequest, NextResponse } from "next/server";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { checkPublicSearchInterpretRateLimit } from "@/lib/rate-limit/public-search-interpret";
import { interpretSearchQuery } from "@/lib/search/interpret-search-query";
import { insertSearchEvent } from "@/lib/search/log-search-event";
import { optionalAuthInApi } from "@/lib/supabase/api-helpers";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(request: NextRequest) {
  const tenantRes = await requirePublicTenant(request);
  if (tenantRes instanceof NextResponse) return tenantRes;
  const { tenantId } = tenantRes;

  const enabled = await isFeatureEnabledServer("search.natural_language", tenantId);
  if (!enabled) {
    return NextResponse.json({
      data: { interpreted: false, source: "none" as const },
      error: null,
    });
  }

  const { user } = await optionalAuthInApi(["customer", "provider_owner", "provider_staff", "superadmin"], request);
  const { searchParams } = new URL(request.url);
  const sessionKey = searchParams.get("session_key");
  const rate = await checkPublicSearchInterpretRateLimit(request, user?.id, sessionKey);
  if (rate) return rate;

  const q = (searchParams.get("q") ?? "").trim().slice(0, 160);
  if (!q) {
    return NextResponse.json({ data: { interpreted: false }, error: null });
  }

  const lat = searchParams.get("lat");
  const lng = searchParams.get("lng");
  const locale = searchParams.get("locale") ?? undefined;
  const categoryContext = searchParams.get("category") ?? undefined;

  const result = await interpretSearchQuery({
    tenantId,
    q,
    locale,
    lat: lat ? Number(lat) : undefined,
    lng: lng ? Number(lng) : undefined,
    categoryContext,
  });

  const latency = (result as { latency_ms?: number }).latency_ms;
  const aiCost = (result as { ai_cost_usd?: number }).ai_cost_usd;

  const logRow = () =>
    insertSearchEvent({
      tenant_id: tenantId,
      platform: searchParams.get("platform") === "customer" ? "customer" : "web",
      locale: locale ?? "en",
      session_key: sessionKey,
      user_id: user?.id ?? null,
      query_kind: result.interpreted ? "interpreted" : "keyword_fallback",
      source: result.source ?? null,
      coverage: result.coverage ?? null,
      latency_ms: latency ?? null,
      category_slug: result.params?.category ?? null,
      place_label: result.params?.place ?? null,
      lat_r: result.params?.lat ? Math.round(Number(result.params.lat) * 100) / 100 : null,
      lng_r: result.params?.lng ? Math.round(Number(result.params.lng) * 100) / 100 : null,
      radius_km: result.params?.radius_km ? Number(result.params.radius_km) : null,
      price_max: result.params?.price_max ? Number(result.params.price_max) : null,
      query_text_redacted: q,
      ai_cost_usd: aiCost ?? null,
    });

  const searchId = await logRow();
  const payload = searchId ? { ...result, search_id: searchId } : result;
  const {
    latency_ms: _latencyMs,
    ai_cost_usd: _aiCostUsd,
    ...clientPayload
  } = payload as typeof payload & { latency_ms?: number; ai_cost_usd?: number };

  return NextResponse.json({ data: clientPayload, error: null });
}