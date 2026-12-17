import type { PublicProfilePromotion } from "@/types/beautonomi";

/**
 * Offers shown on a public salon profile. The profile is loaded with the
 * service role, so this filter has to match the public promotions policy
 * and checkout: active, inside the date window, and under the usage cap.
 * A code that fails those checks is what checkout reports as invalid.
 */
export function mapPublicProfilePromotions(rows: unknown, currency: string): PublicProfilePromotion[] {
  if (!Array.isArray(rows)) return [];
  const now = Date.now();
  const out: PublicProfilePromotion[] = [];
  for (const raw of rows) {
    const r = raw as Record<string, unknown>;
    if (!r?.code || typeof r.code !== "string") continue;
    if (r.is_active === false) continue;
    const vf = r.valid_from ? new Date(String(r.valid_from)).getTime() : 0;
    const vu = r.valid_until ? new Date(String(r.valid_until)).getTime() : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(vf) || !Number.isFinite(vu) || now < vf || now > vu) continue;
    const limitRaw = r.usage_limit ?? r.max_uses;
    const limit = limitRaw == null || limitRaw === "" ? null : Number(limitRaw);
    const used = Number(r.usage_count ?? r.uses_count ?? 0);
    if (limit != null && Number.isFinite(limit) && Number.isFinite(used) && used >= limit) continue;
    const type = String(r.type || "");
    const val = Number(r.value ?? 0);
    const savings =
      type === "percentage"
        ? `${Math.min(100, Math.max(0, Number.isFinite(val) ? val : 0))}% off`
        : `${currency} ${Number.isFinite(val) ? val.toFixed(0) : "0"} off`;
    const title = typeof r.name === "string" && r.name.trim() ? r.name.trim() : r.code;
    const desc = typeof r.description === "string" && r.description.trim() ? r.description.trim() : null;
    out.push({ code: r.code.toUpperCase(), title, description: desc, savings_label: savings });
    if (out.length >= 6) break;
  }
  return out;
}
