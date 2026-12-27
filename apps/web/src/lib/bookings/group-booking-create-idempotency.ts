import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { successResponse, errorResponse } from "@/lib/supabase/api-helpers";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const IN_PROGRESS_MS = 3 * 60 * 1000;

export function normalizeGroupClientRequestId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

type ExistingGroupRow = {
  id: string;
  ref_number?: string | null;
  scheduled_at?: string;
  status?: string;
  created_at?: string;
};

/**
 * When client_request_id is sent, resolve an existing group before slot checks.
 * Returns a NextResponse to short-circuit, or null to continue create.
 */
export async function resolveGroupBookingCreateByClientRequestId(
  admin: SupabaseClient,
  providerId: string,
  clientRequestId: string,
  expectedParticipantCount: number,
): Promise<NextResponse | null> {
  const { data: existing, error } = await admin
    .from("group_bookings")
    .select("id, ref_number, scheduled_at, status, created_at")
    .eq("provider_id", providerId)
    .eq("client_request_id", clientRequestId)
    .maybeSingle();

  if (error) {
    const message = String(error.message ?? "");
    if (error.code === "42703" || /client_request_id/i.test(message)) {
      return null;
    }
    throw error;
  }
  if (!existing) return null;

  const row = existing as ExistingGroupRow;
  const { count, error: countError } = await admin
    .from("bookings")
    .select("id", { count: "exact", head: true })
    .eq("group_booking_id", row.id)
    .eq("provider_id", providerId)
    .not("status", "in", "(cancelled,no_show)");

  if (countError) throw countError;
  const childCount = count ?? 0;

  if (childCount >= Math.max(1, expectedParticipantCount)) {
    return successResponse({
      id: row.id,
      ref_number: row.ref_number,
      scheduled_at: row.scheduled_at,
      status: row.status,
      deduped: true,
    });
  }

  if (childCount > 0) {
    return errorResponse(
      "This group booking was partially created. Open it from the list or contact support before retrying.",
      "GROUP_CREATE_INCOMPLETE",
      409,
    );
  }

  const createdAt = row.created_at ? Date.parse(row.created_at) : NaN;
  if (Number.isFinite(createdAt) && Date.now() - createdAt < IN_PROGRESS_MS) {
    return errorResponse(
      "This group booking is still being created. Wait a moment and try again.",
      "GROUP_CREATE_IN_PROGRESS",
      409,
    );
  }

  return errorResponse(
    "A previous attempt left an empty group session. Discard it or retry with a new request id.",
    "GROUP_CREATE_INCOMPLETE",
    409,
  );
}