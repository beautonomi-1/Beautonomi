import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { checkResourceAvailability } from "@/lib/resources/assignment";

/**
 * POST /api/public/providers/[slug]/availability/resources/check
 * Check which resources are available for a time range.
 * Body: { resource_ids: string[], start_at: string (ISO), end_at: string (ISO) }
 *       or { resource_ids: string[], date: string (YYYY-MM-DD), time: string (HH:MM), duration_minutes?: number }
 * Returns: { available: Record<resourceId, boolean> }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const tenantRes = await requirePublicTenant(request);
    if (tenantRes instanceof Response) return tenantRes;
    const { tenantId } = tenantRes;

    const supabase = getSupabaseAdmin();
    const rawSlug = (await params).slug;
    let slug: string;
    try { slug = decodeURIComponent(rawSlug); } catch { slug = rawSlug; }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slug);
    const body = await request.json().catch(() => ({}));

    const resourceIds = Array.isArray(body.resource_ids)
      ? body.resource_ids.filter((id: any) => typeof id === "string")
      : [];
    if (resourceIds.length === 0) {
      return NextResponse.json({ available: {}, error: null });
    }

    let startAt: Date;
    let endAt: Date;

    if (body.start_at && body.end_at) {
      startAt = new Date(body.start_at);
      endAt = new Date(body.end_at);
    } else if (body.date && body.time) {
      const durationMinutes = typeof body.duration_minutes === "number" ? body.duration_minutes : 60;
      const dateStr = String(body.date).trim();
      const timeStr = String(body.time).trim();
      startAt = new Date(`${dateStr}T${timeStr}:00`);
      endAt = new Date(startAt.getTime() + durationMinutes * 60 * 1000);
    } else {
      return NextResponse.json(
        { available: {}, error: { message: "Provide start_at/end_at or date/time and optional duration_minutes" } },
        { status: 400 }
      );
    }

    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      return NextResponse.json(
        { available: {}, error: { message: "Invalid date or time" } },
        { status: 400 }
      );
    }

    // Use admin client to bypass RLS — consistent with the SSR profile loader
    const { data: provider } = await supabase
      .from("providers")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq(isUuid ? "id" : "slug", slug)
      .maybeSingle();

    if (!provider) {
      return NextResponse.json(
        { available: {}, error: { message: "Provider not found" } },
        { status: 404 }
      );
    }

    const participantServices: string[][] = Array.isArray(body.participant_services)
      ? body.participant_services
          .filter((row: unknown): row is unknown[] => Array.isArray(row))
          .map((row: unknown[]) => row.filter((id): id is string => typeof id === "string" && id.length > 0))
          .filter((row: string[]) => row.length > 0)
      : [];
    let partySeats: Record<string, number> | undefined;
    if (participantServices.length > 0) {
      const { getActiveOfferingResourceLinks, seatCountsForParticipantOfferings, linksForVisitMode } = await import(
        "@/lib/resources/assignment"
      );
      const offeringIds = [...new Set(participantServices.flat())];
      partySeats = seatCountsForParticipantOfferings(
        participantServices,
        linksForVisitMode(
          await getActiveOfferingResourceLinks(supabase, offeringIds),
          typeof body.location_type === "string" ? body.location_type : null,
        ),
      );
    }

    const result = await checkResourceAvailability(
      supabase,
      resourceIds,
      startAt,
      endAt,
      undefined,
      undefined,
      partySeats,
    );

    const available: Record<string, boolean> = {};
    for (const id of resourceIds) {
      available[id] = !result.conflicts.some((c) => c.resource_id === id);
    }

    return NextResponse.json({ available, error: null });
  } catch (error) {
    console.error("Error in POST resources/check:", error);
    return NextResponse.json(
      { available: {}, error: { message: "Failed to check availability" } },
      { status: 500 }
    );
  }
}
