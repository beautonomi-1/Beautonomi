import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getBookingsAdminClient } from "@/lib/bookings/bookings-admin-write";
import { getStorageServiceClientOrUser } from "@/lib/supabase/storage-service-client";
import {
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";
import { mimeMatchesAllowed, resolveUploadMime } from "@/lib/uploads/resolve-upload-mime";
import { normalizeImageUploadBuffer } from "@/lib/uploads/normalize-image-buffer";

const BUCKET = "booking-documents";
const MAX_SIZE = 5 * 1024 * 1024; // 5MB
const ALLOWED_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
];

/**
 * POST /api/provider/bookings/[id]/consent-document
 * Upload a consent/waiver document for a booking. Stores file in booking-documents and
 * saves URL in bookings.provider_form_responses[formId]._consent_document_url.
 * Body: multipart with form_id (UUID), file (single file).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) return permissionCheck.response!;
    const { user } = permissionCheck;
    const supabase = await getSupabaseServer(request);
    const { id: bookingId } = await params;

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, bookingId, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    const { data: booking, error: bookError } = await supabase
      .from("bookings")
      .select("id, provider_id, provider_form_responses")
      .eq("id", bookingId)
      .eq("provider_id", providerId)
      .single();

    if (bookError || !booking) return notFoundResponse("Booking not found");

    const formData = await request.formData();
    const formId = formData.get("form_id") as string | null;
    const file = formData.get("file") as File | null;

    if (!formId?.trim()) {
      return errorResponse("form_id is required", "VALIDATION_ERROR", 400);
    }
    if (!file || !(file instanceof File) || file.size === 0) {
      return errorResponse("file is required", "VALIDATION_ERROR", 400);
    }
    if (!mimeMatchesAllowed(file.type, file.name, ALLOWED_TYPES)) {
      return errorResponse("Invalid file type. Allowed: PDF, JPEG, PNG, WebP, GIF, HEIC.", "VALIDATION_ERROR", 400);
    }
    if (file.size > MAX_SIZE) {
      return errorResponse("File size exceeds 5MB limit", "VALIDATION_ERROR", 413);
    }

    const resolvedType = resolveUploadMime(file.type, file.name);
    const arrayBuffer = await file.arrayBuffer();
    let buffer: Buffer = Buffer.from(arrayBuffer);
    let contentType = resolvedType || file.type;
    let ext = file.name.split(".").pop()?.toLowerCase() || "pdf";
    if (contentType.startsWith("image/")) {
      const normalized = await normalizeImageUploadBuffer(buffer, resolvedType, file.name);
      buffer = Buffer.from(normalized.buffer);
      contentType = normalized.mime;
      ext = normalized.ext;
    }
    const safeExt = ["pdf", "jpg", "jpeg", "png", "webp", "gif"].includes(ext) ? ext : "bin";
    const suffix = Math.random().toString(36).slice(2, 10);
    const path = `${Date.now()}-${bookingId}/consent-${formId}-${suffix}.${safeExt}`;

    const storageClient = getStorageServiceClientOrUser(supabase);

    const { error: uploadError } = await storageClient.storage.from(BUCKET).upload(path, buffer, {
      contentType,
      cacheControl: "3600",
      upsert: false,
    });

    if (uploadError) {
      console.error("Consent document upload error:", uploadError);
      return handleApiError(uploadError, "Failed to upload document");
    }

    const { data: { publicUrl } } = storageClient.storage.from(BUCKET).getPublicUrl(path);

    const responses = (booking.provider_form_responses as Record<string, Record<string, unknown>>) || {};
    const formFields = responses[formId] || {};
    const updated = { ...formFields, _consent_document_url: publicUrl };
    const newResponses = { ...responses, [formId]: updated };

    const bookingsAdmin = getBookingsAdminClient();
    const { error: updateError } = await bookingsAdmin
      .from("bookings")
      .update({
        provider_form_responses: newResponses,
        updated_at: new Date().toISOString(),
      })
      .eq("id", bookingId)
      .eq("provider_id", providerId);

    if (updateError) throw updateError;

    return successResponse({ url: publicUrl, formId });
  } catch (error) {
    return handleApiError(error, "Failed to upload consent document");
  }
}
