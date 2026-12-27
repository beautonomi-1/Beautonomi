import {
  convertHeicBufferToJpeg,
  decodeExploreImageInput,
  isJpegBuffer,
  looksLikeHeic,
} from "@/lib/explore/decode-explore-image";
import { resolveUploadMime } from "@/lib/uploads/resolve-upload-mime";

export type NormalizedImageUpload = {
  buffer: Buffer;
  mime: string;
  ext: string;
};

function extFromMime(mime: string): string {
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  if (mime.includes("avif")) return "avif";
  return "jpg";
}

function isHeicMime(mime: string): boolean {
  return mime === "image/heic" || mime === "image/heif";
}

/** Convert HEIC/HEIF uploads to JPEG so storage buckets and browsers can use them. */
export async function normalizeImageUploadBuffer(
  input: Buffer,
  declaredType: string | null | undefined,
  fileName?: string | null,
): Promise<NormalizedImageUpload> {
  const mime = resolveUploadMime(declaredType, fileName);
  if (looksLikeHeic(input) || isHeicMime(mime)) {
    if (!looksLikeHeic(input) && isJpegBuffer(input)) {
      return { buffer: input, mime: "image/jpeg", ext: "jpg" };
    }
    const jpeg = looksLikeHeic(input)
      ? await decodeExploreImageInput(input)
      : await convertHeicBufferToJpeg(input);
    if (!isJpegBuffer(jpeg) || looksLikeHeic(jpeg)) {
      throw new Error("This HEIC photo could not be converted to JPEG");
    }
    return { buffer: jpeg, mime: "image/jpeg", ext: "jpg" };
  }
  return { buffer: input, mime: mime || "image/jpeg", ext: extFromMime(mime || "image/jpeg") };
}
