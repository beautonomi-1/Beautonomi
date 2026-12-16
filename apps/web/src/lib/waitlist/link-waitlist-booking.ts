import { waitlistBookingNotes } from "@/lib/waitlist/waitlist-match-filter";

const ENTRY_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function notesWithWaitlistMarker(
  existing: string | null | undefined,
  entryId: string,
): string {
  const marker = waitlistBookingNotes(entryId);
  const current = (existing ?? "").trim();
  if (!current) return marker;
  if (current.includes(entryId)) return current;
  return `${current}\n${marker}`;
}

type LinkClient = { from: (table: string) => any };

export async function claimWaitlistEntry(
  supabase: LinkClient,
  input: { providerId: string; waitlistEntryId: string },
): Promise<{ claimed: boolean; previousStatus: "waiting" | "contacted" | null }> {
  const entryId = input.waitlistEntryId.trim();
  if (!ENTRY_ID.test(entryId) || !input.providerId) {
    return { claimed: false, previousStatus: null };
  }
  const { data: entry, error } = await supabase
    .from("waitlist_entries")
    .select("id, status")
    .eq("id", entryId)
    .eq("provider_id", input.providerId)
    .maybeSingle();
  if (error || !entry) return { claimed: false, previousStatus: null };
  if (entry.status !== "waiting" && entry.status !== "contacted") {
    return { claimed: false, previousStatus: null };
  }
  const { data: updated, error: updateError } = await supabase
    .from("waitlist_entries")
    .update({ status: "booked" })
    .eq("id", entryId)
    .eq("provider_id", input.providerId)
    .eq("status", entry.status)
    .select("id");
  if (updateError || !updated?.length) return { claimed: false, previousStatus: null };
  return { claimed: true, previousStatus: entry.status };
}

export async function releaseWaitlistClaim(
  supabase: LinkClient,
  input: {
    providerId: string;
    waitlistEntryId: string;
    previousStatus: "waiting" | "contacted";
  },
): Promise<void> {
  await supabase
    .from("waitlist_entries")
    .update({ status: input.previousStatus })
    .eq("id", input.waitlistEntryId)
    .eq("provider_id", input.providerId)
    .eq("status", "booked");
}



/** Mark a waiting or contacted waitlist row booked and store its id on the appointment. */
export async function linkWaitlistEntryToBooking(
  supabase: LinkClient,
  input: { providerId: string; bookingId: string; waitlistEntryId: string },
): Promise<{ linked: boolean }> {
  const entryId = input.waitlistEntryId.trim();
  if (!ENTRY_ID.test(entryId) || !input.bookingId || !input.providerId) {
    return { linked: false };
  }

  const { data: entry, error: entryError } = await supabase
    .from("waitlist_entries")
    .select("id, status, provider_id")
    .eq("id", entryId)
    .eq("provider_id", input.providerId)
    .maybeSingle();
  if (entryError || !entry) return { linked: false };
  if (entry.status === "booked") return { linked: true };
  if (entry.status !== "waiting" && entry.status !== "contacted") return { linked: false };

  const { data: booking, error: bookingError } = await supabase
    .from("bookings")
    .select("id, notes")
    .eq("id", input.bookingId)
    .eq("provider_id", input.providerId)
    .maybeSingle();
  if (bookingError || !booking) return { linked: false };

  const notes = notesWithWaitlistMarker(booking.notes, entryId);
  const { error: notesError } = await supabase
    .from("bookings")
    .update({ notes })
    .eq("id", input.bookingId)
    .eq("provider_id", input.providerId);
  if (notesError) return { linked: false };

  const { data: updated, error: statusError } = await supabase
    .from("waitlist_entries")
    .update({ status: "booked" })
    .eq("id", entryId)
    .eq("provider_id", input.providerId)
    .in("status", ["waiting", "contacted"])
    .select("id");
  if (statusError || !updated?.length) return { linked: false };
  return { linked: true };
}
