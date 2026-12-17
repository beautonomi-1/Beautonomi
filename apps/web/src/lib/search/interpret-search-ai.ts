import "server-only";
import { callAgentLlm } from "@/lib/agents/llm";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import type { ParseCategoryInput, ParsedSearchParts } from "@beautonomi/utils";

const SCHEMA = {
  type: "object",
  properties: {
    category_slug: { type: "string" },
    subcategory_slug: { type: "string" },
    place_text: { type: "string" },
    near_me: { type: "boolean" },
    price_max: { type: "number" },
    price_min: { type: "number" },
    at_home: { type: "boolean" },
    date: { type: "string" },
    time_preference: { type: "string" },
    rating_min: { type: "number" },
    sort_by: { type: "string" },
  },
  additionalProperties: false,
} as const;

async function agentIdForSearchUnderstanding(): Promise<string | null> {
  const supabase = getSupabaseAdmin();
  const { data } = await supabase.from("agent_definitions").select("id").eq("key", "search-understanding").maybeSingle();
  return (data as { id?: string } | null)?.id ?? null;
}

export async function interpretWithAi(args: {
  text: string;
  locale: string;
  categories: ParseCategoryInput[];
  tenantId: string;
}): Promise<{ parts: ParsedSearchParts; costUsd: number } | null> {
  const agentId = await agentIdForSearchUnderstanding();
  if (!agentId) return null;

  const slugList = args.categories.map((c) => c.slug).join(", ");
  const llm = await callAgentLlm({
    agentId,
    featureKey: "search.query_understand",
    task: "extraction",
    tenantId: args.tenantId,
    maxCostUsd: 0.01,
    system: `Extract beauty marketplace search filters. Return JSON only. Valid category_slug values: ${slugList}. Use ISO dates YYYY-MM-DD. place_text is raw geocodable text.`,
    user: args.text.slice(0, 160),
    schema: SCHEMA as unknown as Record<string, unknown>,
  });

  if (!llm.configured || llm.success !== true) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(llm.text) as Record<string, unknown>;
  } catch {
    return null;
  }

  const parts: ParsedSearchParts = { coverage: 0.5, interpreted: false };
  const slug = parsed.category_slug as string | undefined;
  if (slug && args.categories.some((c) => c.slug === slug)) {
    parts.categorySlug = slug;
  }
  if (parsed.subcategory_slug) parts.subcategorySlug = String(parsed.subcategory_slug);
  if (parsed.place_text) parts.placeText = String(parsed.place_text).slice(0, 120);
  if (parsed.near_me === true) parts.nearMe = true;
  if (typeof parsed.price_max === "number") parts.priceMax = Math.round(parsed.price_max);
  if (typeof parsed.price_min === "number") parts.priceMin = Math.round(parsed.price_min);
  if (parsed.at_home === true) parts.atHome = true;
  if (parsed.date) parts.date = String(parsed.date);
  const tp = parsed.time_preference as string | undefined;
  if (tp === "morning" || tp === "afternoon" || tp === "evening") parts.timePreference = tp;
  if (typeof parsed.rating_min === "number") parts.ratingMin = parsed.rating_min;
  const sort = parsed.sort_by as string | undefined;
  if (sort) parts.sortBy = sort as ParsedSearchParts["sortBy"];

  parts.interpreted = Boolean(
    parts.categorySlug || parts.nearMe || parts.placeText || parts.priceMax != null || parts.priceMin != null,
  );
  parts.coverage = parts.interpreted ? 0.75 : 0.3;
  return { parts, costUsd: llm.costUsd ?? 0 };
}