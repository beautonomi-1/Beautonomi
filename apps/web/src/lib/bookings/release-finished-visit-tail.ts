import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * A finished visit only keeps the chair and the stylist for the time already used.
 * The saved service length stays on duration_minutes. The unused end is released
 * so the next client can book it on the database that is running today.
 */
export async function releaseFinishedVisitTail(
  supabase: SupabaseClient,
  bookingId: string,
  completedAt: Date,
): Promise<void> {
  const done = completedAt.getTime();
  if (!bookingId || !Number.isFinite(done)) return;
  try {
    await clipOccupancy(supabase, "booking_services", bookingId, done);
    await clipOccupancy(supabase, "booking_resources", bookingId, done);
  } catch (error) {
    console.error("[release-finished-visit] unused time stayed on the visit", error);
  }
}

export async function releaseFinishedVisitTails(
  supabase: SupabaseClient,
  bookingIds: string[],
  completedAt: Date,
): Promise<void> {
  for (const bookingId of [...new Set(bookingIds.filter(Boolean))]) {
    await releaseFinishedVisitTail(supabase, bookingId, completedAt);
  }
}

async function clipOccupancy(
  supabase: SupabaseClient,
  table: "booking_services" | "booking_resources",
  bookingId: string,
  doneMs: number,
): Promise<void> {
  const { data, error } = await supabase
    .from(table)
    .select("id, scheduled_start_at, scheduled_end_at")
    .eq("booking_id", bookingId);
  if (error) {
    if (error.code === "42P01") return;
    console.error(`[release-finished-visit] ${table} could not be read`, error);
    return;
  }
  const doneIso = new Date(doneMs).toISOString();
  for (const row of (data ?? []) as Array<{
    id: string;
    scheduled_start_at?: string | null;
    scheduled_end_at?: string | null;
  }>) {
    const endMs = new Date(String(row.scheduled_end_at ?? "")).getTime();
    if (!Number.isFinite(endMs) || endMs <= doneMs) continue;
    const startMs = new Date(String(row.scheduled_start_at ?? "")).getTime();
    const patch =
      Number.isFinite(startMs) && doneMs < startMs
        ? { scheduled_start_at: doneIso, scheduled_end_at: doneIso }
        : { scheduled_end_at: doneIso };
    const { error: updateError } = await supabase.from(table).update(patch).eq("id", row.id);
    if (updateError) {
      console.error(`[release-finished-visit] ${table} could not be updated`, updateError);
    }
  }
}
