import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { isExploreImageDecodeError } from "@/lib/explore/decode-explore-image";
import { normalizeImageUploadBuffer } from "@/lib/uploads/normalize-image-buffer";

describe("normalizeImageUploadBuffer", () => {
  it("converts a real HEIC fixture to JPEG", async () => {
    const input = readFileSync(join(__dirname, "../../explore/__tests__/fixtures/sample.heic"));
    const result = await normalizeImageUploadBuffer(input, "image/heic", "photo.heic");
    expect(result.mime).toBe("image/jpeg");
    expect(result.ext).toBe("jpg");
    expect(result.buffer[0]).toBe(0xff);
    expect(result.buffer[1]).toBe(0xd8);
  });

  it("keeps JPEG bytes even when the picker labels them as HEIC", async () => {
    const jpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .jpeg()
      .toBuffer();
    const result = await normalizeImageUploadBuffer(jpeg, "image/heic", "photo.heic");
    expect(result.mime).toBe("image/jpeg");
    expect(result.buffer.equals(jpeg)).toBe(true);
  });

  it("does not relabel unrelated Sharp failures as photo decode errors", () => {
    expect(isExploreImageDecodeError(new Error("Input buffer is empty"))).toBe(false);
    expect(isExploreImageDecodeError(new Error("heif: Unsupported feature: Unsupported codec"))).toBe(true);
  });
});
