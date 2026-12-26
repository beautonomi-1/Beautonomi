import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { requireRoleInApi, successResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { ALL_ADMIN_ROLES } from "@/lib/admin-sections";
import type { UserRole } from "@/types/beautonomi";
import { getStorageServiceClientOrUser } from "@/lib/supabase/storage-service-client";
import { mimeMatchesAllowed, resolveUploadMime } from "@/lib/uploads/resolve-upload-mime";
import { normalizeImageUploadBuffer } from "@/lib/uploads/normalize-image-buffer";

/** Must match `405_storage_product_images_bucket.sql` (not the legacy non-existent `public` bucket). */
const PRODUCT_UPLOAD_BUCKET =
  process.env.STORAGE_PRODUCT_BUCKET?.trim() || "product-images";

/**
 * POST /api/upload
 *
 * Upload a file to Supabase Storage (product catalogue images under folder `products/`).
 */
export async function POST(request: NextRequest) {
  try {
    const uploadRoles: UserRole[] = [
      "provider_owner",
      "provider_staff",
      "customer",
      "superadmin",
      ...ALL_ADMIN_ROLES,
    ];
    await requireRoleInApi(uploadRoles, request);

    const supabase = await getSupabaseServer();
    const storageClient = getStorageServiceClientOrUser(supabase);
    const formData = await request.formData();
    
    const file = formData.get("file") as File;
    const folder = formData.get("folder") as string || "uploads";

    if (!file) {
      return errorResponse("No file provided", "VALIDATION_ERROR", 400);
    }

    // Validate file type (images only for now)
    const allowedTypes = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif"];
    if (!mimeMatchesAllowed(file.type, file.name, allowedTypes)) {
      return errorResponse("Invalid file type. Only images are allowed.", "VALIDATION_ERROR", 400);
    }

    // Validate file size (max 5MB)
    const maxSize = 5 * 1024 * 1024; // 5MB
    if (file.size > maxSize) {
      return errorResponse("File size exceeds 5MB limit", "VALIDATION_ERROR", 400);
    }

    // Generate unique filename
    const arrayBuffer = await file.arrayBuffer();
    const normalized = await normalizeImageUploadBuffer(
      Buffer.from(arrayBuffer),
      resolveUploadMime(file.type, file.name),
      file.name,
    );
    if (normalized.buffer.length > maxSize) {
      return errorResponse("File size exceeds 5MB limit", "VALIDATION_ERROR", 400);
    }
    const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.${normalized.ext}`;
    const filePath = `${folder}/${fileName}`;

    const { data: _uploadData, error: uploadError } = await storageClient.storage
      .from(PRODUCT_UPLOAD_BUCKET)
      .upload(filePath, normalized.buffer, {
        contentType: normalized.mime,
        upsert: false,
      });

    if (uploadError) {
      console.error("Storage upload error:", uploadError);
      return errorResponse(
        `Failed to upload file: ${uploadError.message}`,
        "UPLOAD_ERROR",
        500,
        uploadError
      );
    }

    // Get public URL
    const { data: urlData } = storageClient.storage
      .from(PRODUCT_UPLOAD_BUCKET)
      .getPublicUrl(filePath);

    const publicUrl = urlData.publicUrl;

    return successResponse({ url: publicUrl, path: filePath });
  } catch (error) {
    return handleApiError(error, "Failed to upload file");
  }
}
