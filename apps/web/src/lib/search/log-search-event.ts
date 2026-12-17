import "server-only";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { redactPii } from "@/lib/ai/pii-redact";

export async function insertSearchEvent(row: {
  tenant_id: string;
  platform: "web" | "customer";
  locale: string;
  session_key?: string | null;
  user_id?: string | null;
  query_kind: string;
  source?: string | null;
  fallback_reason?: string | null;
  coverage?: number | null;
  latency_ms?: number | null;
  cache_hit?: boolean;
  category_slug?: string | null;
  place_label?: string | null;
  lat_r?: number | null;
  lng_r?: number | null;
  radius_km?: number | null;
  price_max?: number | null;
  currency?: string | null;
  result_count?: number | null;
  zero_result?: boolean;
  query_text_redacted?: string | null;
  ai_cost_usd?: number | null;
}): Promise<string | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("search_events")
    .insert({
      ...row,
      query_text_redacted: row.query_text_redacted ? redactPii(row.query_text_redacted).slice(0, 160) : null,
    })
    .select("id")
    .maybeSingle();
  if (error) {
    console.warn("[search_events] insert failed", error);
    return null;
  }
  return (data as { id: string } | null)?.id ?? null;
}