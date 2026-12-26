const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "heif",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "miaf",
]);

/** True when the buffer is an ISO-BMFF HEIC/HEIF still, not AVIF. */
export function looksLikeHeic(input: Buffer): boolean {
  if (input.length < 12) return false;
  if (input.toString("ascii", 4, 8) !== "ftyp") return false;
  const brand = input.toString("ascii", 8, 12).toLowerCase();
  return HEIC_BRANDS.has(brand);
}

export function isJpegBuffer(input: Buffer): boolean {
  return input.length >= 2 && input[0] === 0xff && input[1] === 0xd8;
}

/** Convert HEIC/HEIF bytes to JPEG. Always runs the decoder. */
export async function convertHeicBufferToJpeg(input: Buffer): Promise<Buffer> {
  const convert = (await import("heic-convert")).default;
  // libheif-js rejects some Buffer subclasses from test/bundler environments.
  const bytes = Uint8Array.from(input);
  const output = await convert({ buffer: bytes, format: "JPEG", quality: 0.92 });
  const jpeg = Buffer.from(output);
  if (!isJpegBuffer(jpeg)) {
    throw new Error("HEIC conversion did not produce a JPEG");
  }
  return jpeg;
}

/**
 * Sharp on this platform can read HEIC metadata but cannot decode HEVC pixels.
 * Convert HEIC/HEIF to JPEG before Sharp resize/watermark.
 */
export async function decodeExploreImageInput(input: Buffer): Promise<Buffer> {
  if (!looksLikeHeic(input)) return input;
  return convertHeicBufferToJpeg(input);
}

export function isExploreImageDecodeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /heif|heic|hevc|unsupported image format|VipsJpeg|bad seek|corrupt header/i.test(message);
}
