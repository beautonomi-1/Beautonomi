import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { requireRoleInApi, successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { requireSocialAccess } from "@/lib/safety/require-social-access";
import {
  getStorageServiceClientOrUser,
  hasSupabaseStorageServiceRole,
} from "@/lib/supabase/storage-service-client";
import { mimeMatchesAllowed } from "@/lib/uploads/resolve-upload-mime";
import { normalizeImageUploadBuffer } from "@/lib/uploads/normalize-image-buffer";

/**
 * POST /api/me/avatar
 * Upload user avatar
 */
export async function POST(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(['customer', 'provider_owner', 'provider_staff', 'superadmin'], request);
    if (user.role === "customer") {
      await requireSocialAccess(user.id, "ugc_create", request);
    }
    const supabase = await getSupabaseServer(request);
    const storageClient = getStorageServiceClientOrUser(supabase);

    const formData = await request.formData();
    const file = formData.get('file') as File;

    if (!file) {
      return NextResponse.json(
        { error: "No file provided" },
        { status: 400 }
      );
    }

    // Validate file type
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
    if (!mimeMatchesAllowed(file.type, file.name, allowedTypes)) {
      return NextResponse.json(
        { error: "Invalid file type. Only JPEG, PNG, WebP, and HEIC are allowed." },
        { status: 400 }
      );
    }

    // Validate file size (5MB max)
    const maxSize = 5 * 1024 * 1024; // 5MB
    if (file.size > maxSize) {
      return NextResponse.json(
        { error: "File size exceeds 5MB limit." },
        { status: 400 }
      );
    }

    // Generate file path - use simpler path format
    const arrayBuffer = await file.arrayBuffer();
    const normalized = await normalizeImageUploadBuffer(Buffer.from(arrayBuffer), file.type, file.name);
    if (normalized.buffer.length > maxSize) {
      return NextResponse.json(
        { error: "File size exceeds 5MB limit." },
        { status: 400 }
      );
    }
    const fileName = `avatar-${Date.now()}.${normalized.ext}`;
    const filePath = `${user.id}/${fileName}`;
    const buffer = normalized.buffer;

    console.log('Uploading avatar:', {
      filePath,
      fileSize: file.size,
      fileType: normalized.mime,
      userId: user.id,
    });

    // Only trust listBuckets when using service role; anon/session clients often return an empty list.
    if (hasSupabaseStorageServiceRole()) {
      const { data: buckets, error: bucketError } = await storageClient.storage.listBuckets();
      if (bucketError) {
        console.warn('[avatar] listBuckets:', bucketError.message);
      } else {
        const avatarsBucket = buckets?.find((b) => b.name === 'avatars');
        if (!avatarsBucket) {
          throw new Error(
            'Storage bucket "avatars" not found. Please create it in Supabase Dashboard > Storage.'
          );
        }
      }
    }

    // Upload to Supabase Storage
    // First, try to delete existing avatar if it exists (optional cleanup)
    try {
      const existingFiles = await storageClient.storage
        .from('avatars')
        .list(`${user.id}/`, {
          search: 'avatar-',
        });
      
      if (existingFiles.data && existingFiles.data.length > 0) {
        // Delete old avatars
        const oldFiles = existingFiles.data.map(f => `${user.id}/${f.name}`);
        await storageClient.storage
          .from('avatars')
          .remove(oldFiles);
      }
    } catch (cleanupError) {
      // Ignore cleanup errors, proceed with upload
      console.warn('Could not clean up old avatars:', cleanupError);
    }

    const { data: uploadData, error: uploadError } = await storageClient.storage
      .from('avatars')
      .upload(filePath, buffer, {
        contentType: normalized.mime,
        cacheControl: '3600',
        upsert: true,
      });

    if (uploadError) {
      console.error('Avatar upload error:', {
        message: uploadError.message,
        status: (uploadError as any).status || (uploadError as any).statusCode,
        name: uploadError.name,
        error: JSON.stringify(uploadError, Object.getOwnPropertyNames(uploadError)),
        filePath,
        fileSize: file.size,
        fileType: normalized.mime,
        userId: user.id,
      });
      
      // Provide more specific error messages
      const errorMsg = uploadError.message || '';
      
      if (errorMsg.includes('Bucket not found') || errorMsg.includes('does not exist') || errorMsg.includes('The resource was not found')) {
        throw new Error('Storage bucket "avatars" not found. Please create it in Supabase Dashboard > Storage.');
      }
      
      if (errorMsg.includes('row-level security') || errorMsg.includes('RLS') || errorMsg.includes('permission')) {
        throw new Error('Permission denied. Please check storage bucket policies in Supabase Dashboard.');
      }
      
      if (errorMsg.includes('duplicate') || errorMsg.includes('already exists')) {
        // File already exists, try to get the URL
        const { data: { publicUrl } } = storageClient.storage
          .from('avatars')
          .getPublicUrl(filePath);
        return successResponse({ url: publicUrl, path: filePath });
      }
      
      // Return the actual error message for debugging
      throw new Error(`Upload failed: ${errorMsg || 'Unknown error'}`);
    }

    if (!uploadData) {
      throw new Error('Upload succeeded but no data returned');
    }

    // Get public URL
    const { data: { publicUrl } } = storageClient.storage
      .from('avatars')
      .getPublicUrl(uploadData.path);

    return successResponse({ url: publicUrl, path: uploadData.path });
  } catch (error) {
    console.error('Avatar upload route error:', {
      error,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return handleApiError(error, "Failed to upload avatar");
  }
}
