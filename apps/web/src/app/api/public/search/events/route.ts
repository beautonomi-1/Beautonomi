import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { redactPii } from "@/lib/ai/pii-redact";

export const dynamic = "force-dynamic";

const eventSchema = z.object({
  events: z
    .array(
      z.object({
        search_id: z.string().uuid().optional(),
        action: z.string().optional(),
        result_count: z.number().optional(),
        platform: z.enum(["web", "customer"]).optional(),
      }),
    )
    .max(20),
});

export async function POST(request: Request) {
  const tenantRes = await requirePublicTenant(request);
  if (tenantRes instanceof NextResponse) return tenantRes;

  try {
    const body = eventSchema.parse(await request.json());
    const supabase = getSupabaseAdmin();
    for (const ev of body.events) {
      if (ev.search_id && ev.action) {
        await supabase.from("search_event_actions").insert({
          search_id: ev.search_id,
          action: ev.action,
        });
      }
      if (ev.search_id && ev.result_count != null) {
        await supabase
          .from("search_events")
          .update({ result_count: ev.result_count, zero_result: ev.result_count === 0 })
          .eq("id", ev.search_id)
          .eq("tenant_id", tenantRes.tenantId);
      }
    }
    void redactPii;
    return NextResponse.json({ data: { ok: true }, error: null });
  } catch {
    return NextResponse.json({ data: null, error: { code: "VALIDATION_ERROR" } }, { status: 400 });
  }
}