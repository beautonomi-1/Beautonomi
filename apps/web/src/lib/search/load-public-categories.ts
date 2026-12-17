import { getSupabaseAdmin } from "@/lib/supabase/admin";
import type { ParseCategoryInput } from "@beautonomi/utils";

let cache: { at: number; data: ParseCategoryInput[] } | null = null;
const TTL_MS = 60_000;

export async function loadPublicCategoriesForParse(): Promise<ParseCategoryInput[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data;
  const supabase = getSupabaseAdmin();
  const selectWithI18n = `
    id, slug, name, name_i18n,
    subcategories ( id, slug, name )
  `;
  let { data, error } = await supabase
    .from("global_service_categories")
    .select(selectWithI18n)
    .eq("is_active", true);
  if (error && /name_i18n/i.test(error.message ?? "")) {
    const retry = await supabase
      .from("global_service_categories")
      .select(`id, slug, name, subcategories ( id, slug, name )`)
      .eq("is_active", true);
    data = (retry.data ?? []).map((row) => ({ ...row, name_i18n: null }));
  }
  const parsed = (data ?? []) as ParseCategoryInput[];
  cache = { at: Date.now(), data: parsed };
  return parsed;
}