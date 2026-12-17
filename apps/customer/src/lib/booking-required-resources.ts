import type { ApiClientRequestBody } from "@beautonomi/api";

type ResourceRow = { id: string; is_required?: boolean };

type ApiLike = {
  get: <T>(path: string) => Promise<{ data?: T | null; error?: unknown }>;
  post: <T>(path: string, body: ApiClientRequestBody) => Promise<{ data?: T | null; error?: unknown }>;
};

/**
 * Required rooms/equipment must be chosen before the hold, matching web booking.
 * Returns their ids when the selected slot can take them. Empty when none are required.
 */
export async function requiredResourceIdsBeforeHold(
  api: ApiLike,
  input: {
    providerSlug: string;
    serviceIds: Array<string | null | undefined>;
    startAt: string;
    endAt: string;
    /** The public availability check cannot exclude this booking, so reschedule conflicts stay on the hold API. */
    rescheduleBookingId?: string | null;
    locationType?: string | null;
  },
): Promise<{ ok: true; resourceIds: string[] } | { ok: false }> {
  const serviceIds = [...new Set(input.serviceIds.filter((id): id is string => Boolean(id)))];
  if (!input.providerSlug || serviceIds.length === 0) {
    return { ok: true, resourceIds: [] };
  }

  const listed = await api.get<ResourceRow[]>(
    `/api/public/providers/${encodeURIComponent(input.providerSlug)}/resources?service_ids=${encodeURIComponent(serviceIds.join(","))}&location_type=${encodeURIComponent(input.locationType === "at_home" ? "at_home" : "at_salon")}`,
  );
  const resources = Array.isArray(listed.data) ? listed.data : [];
  const requiredIds = resources.filter((row) => row.is_required && row.id).map((row) => row.id);
  if (requiredIds.length === 0) return { ok: true, resourceIds: [] };
  if (input.rescheduleBookingId) return { ok: true, resourceIds: requiredIds };

  const check = await api.post<{ available?: Record<string, boolean> }>(
    `/api/public/providers/${encodeURIComponent(input.providerSlug)}/availability/resources/check`,
    { resource_ids: requiredIds, start_at: input.startAt, end_at: input.endAt },
  );
  // A failed pre-check must not stop the hold. Booking creation still rejects a taken room.
  if (check.error) return { ok: true, resourceIds: requiredIds };
  const available = check.data?.available ?? {};
  const blocked = requiredIds.some((id) => available[id] === false);
  if (blocked) return { ok: false };
  return { ok: true, resourceIds: requiredIds };
}