import * as ImageManipulator from "expo-image-manipulator";

export function looksLikeHeicUpload(mimeType?: string | null, fileName?: string | null): boolean {
  const mime = (mimeType || "").toLowerCase();
  const name = (fileName || "").toLowerCase();
  return mime.includes("heic") || mime.includes("heif") || name.endsWith(".heic") || name.endsWith(".heif");
}

/** Convert HEIC/HEIF camera-roll photos to JPEG before APIs that reject HEIC or Sharp paths that cannot decode HEVC. */
export async function ensureJpegIfHeic(params: {
  uri: string;
  mimeType?: string | null;
  fileName?: string | null;
}): Promise<{ uri: string; mimeType: string; fileName: string }> {
  const mimeType = params.mimeType?.trim() || "image/jpeg";
  const fileName = params.fileName?.trim() || "photo.jpg";
  if (!looksLikeHeicUpload(mimeType, fileName)) {
    return { uri: params.uri, mimeType, fileName };
  }
  try {
    const converted = await ImageManipulator.manipulateAsync(params.uri, [], {
      compress: 0.9,
      format: ImageManipulator.SaveFormat.JPEG,
    });
    return {
      uri: converted.uri,
      mimeType: "image/jpeg",
      fileName: fileName.replace(/\.(heic|heif)$/i, ".jpg"),
    };
  } catch {
    return { uri: params.uri, mimeType, fileName };
  }
}
