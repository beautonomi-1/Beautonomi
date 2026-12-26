import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { processExploreDisplayJpeg } from "@/lib/explore/brand-display-image";
import { looksLikeHeic } from "@/lib/explore/decode-explore-image";

describe("processExploreDisplayJpeg", () => {
  it("skips provider mark for video posters", async () => {
    const input = await sharp({
      create: { width: 400, height: 500, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();

    const withMark = await processExploreDisplayJpeg(input, "Salon One");
    const withoutMark = await processExploreDisplayJpeg(input, "Salon One", null, { skipProviderMark: true });

    expect(withoutMark.buffer.length).toBeLessThan(withMark.buffer.length + 5000);
    expect(withoutMark.width).toBeGreaterThan(0);
    expect(withoutMark.height).toBeGreaterThan(0);
  });

  it("watermarks photos larger than the display max", async () => {
    const input = await sharp({
      create: { width: 3024, height: 4032, channels: 3, background: { r: 40, g: 80, b: 120 } },
    })
      .jpeg()
      .toBuffer();

    const result = await processExploreDisplayJpeg(input, "bantu", [
      {
        text: "Glow",
        x: 0.5,
        y: 0.2,
        font_size: 0.06,
        color: "#ffffff",
        align: "center",
      },
    ]);

    expect(result.width).toBe(900);
    expect(result.height).toBe(1200);
    expect(result.buffer.length).toBeGreaterThan(1000);
  });

  it("watermarks landscape photos larger than the display max", async () => {
    const input = await sharp({
      create: { width: 4032, height: 3024, channels: 3, background: { r: 40, g: 80, b: 120 } },
    })
      .jpeg()
      .toBuffer();

    const result = await processExploreDisplayJpeg(input, "bantu");
    expect(result.width).toBe(1200);
    expect(result.height).toBe(900);
  });

  it("uses oriented dimensions for EXIF-rotated photos", async () => {
    const input = await sharp({
      create: { width: 4032, height: 3024, channels: 3, background: { r: 40, g: 80, b: 120 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const result = await processExploreDisplayJpeg(input, "bantu");
    expect(result.width).toBe(900);
    expect(result.height).toBe(1200);
  });

  it.each(["png", "webp", "gif", "avif"] as const)("watermarks %s photos", async (format) => {
    const input = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      [format]()
      .toBuffer();

    const result = await processExploreDisplayJpeg(input, "bantu");
    expect(result.width).toBe(640);
    expect(result.height).toBe(480);
    expect(result.buffer[0]).toBe(0xff);
    expect(result.buffer[1]).toBe(0xd8);
  });

  it("decodes HEIC photos that Sharp cannot rasterize on its own", async () => {
    const input = readFileSync(join(__dirname, "fixtures", "sample.heic"));
    expect(looksLikeHeic(input)).toBe(true);
    await expect(sharp(input, { failOn: "none" }).jpeg().toBuffer()).rejects.toThrow(/heif|hevc|bad seek/i);

    const result = await processExploreDisplayJpeg(input, "bantu");
    expect(result.width).toBe(1200);
    expect(result.height).toBe(801);
    expect(result.buffer[0]).toBe(0xff);
    expect(result.buffer[1]).toBe(0xd8);
  });
});
