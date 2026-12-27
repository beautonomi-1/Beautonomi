const EXT_TO_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** Normalize a declared MIME type, falling back to the filename extension. */
export function resolveUploadMime(
  declaredType: string | null | undefined,
  fileName?: string | null,
): string {
  const declared = (declaredType || "").toLowerCase().split(";")[0]?.trim() || "";
  if (declared && declared !== "application/octet-stream") {
    return declared === "image/jpg" ? "image/jpeg" : declared;
  }
  const ext = fileName?.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_MIME[ext] || declared;
}

export function mimeMatchesAllowed(
  declaredType: string | null | undefined,
  fileName: string | null | undefined,
  allowed: readonly string[],
): boolean {
  const mime = resolveUploadMime(declaredType, fileName);
  if (allowed.includes(mime)) return true;
  if (mime === "image/jpeg" && allowed.includes("image/jpg")) return true;
  return false;
}

export function exploreVideoExtFromMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("quicktime") || m.includes("mov")) return "mov";
  return "mp4";
}

/** Signed Explore video uploads previously accepted any declared type. Keep video/* plus unknown mobile types. */
export function isAllowedExploreVideoMime(mime: string | null | undefined): boolean {
  const m = (mime || "").toLowerCase().split(";")[0]?.trim() || "";
  if (!m || m === "application/octet-stream") return true;
  return m.startsWith("video/");
}

export const EXPLORE_ALLOWED_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/3gpp",
  "video/3gpp2",
  "video/x-m4v",
] as const;
