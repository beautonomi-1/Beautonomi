import { describe, expect, it } from "vitest";
import {
  exploreVideoExtFromMime,
  isAllowedExploreVideoMime,
  mimeMatchesAllowed,
  resolveUploadMime,
} from "@/lib/uploads/resolve-upload-mime";

describe("resolveUploadMime", () => {
  it("keeps a declared MIME type", () => {
    expect(resolveUploadMime("image/png", "photo.jpg")).toBe("image/png");
  });

  it("infers JPEG from the filename when the browser omits type", () => {
    expect(resolveUploadMime("", "IMG_1234.JPG")).toBe("image/jpeg");
    expect(resolveUploadMime("application/octet-stream", "clip.mov")).toBe("video/quicktime");
  });

  it("matches allowed types after inference", () => {
    expect(mimeMatchesAllowed("", "avatar.webp", ["image/jpeg", "image/png", "image/webp"])).toBe(true);
    expect(mimeMatchesAllowed("", "notes.txt", ["image/jpeg"])).toBe(false);
  });

  it("maps Explore video MIME types to storage extensions", () => {
    expect(exploreVideoExtFromMime("video/webm")).toBe("webm");
    expect(exploreVideoExtFromMime("video/quicktime")).toBe("mov");
    expect(exploreVideoExtFromMime("video/mp4")).toBe("mp4");
    expect(exploreVideoExtFromMime("video/3gpp")).toBe("mp4");
  });

  it("keeps previously accepted mobile Explore video MIME types", () => {
    expect(isAllowedExploreVideoMime("video/mp4")).toBe(true);
    expect(isAllowedExploreVideoMime("video/3gpp")).toBe(true);
    expect(isAllowedExploreVideoMime("application/octet-stream")).toBe(true);
    expect(isAllowedExploreVideoMime("")).toBe(true);
    expect(isAllowedExploreVideoMime("image/jpeg")).toBe(false);
  });
});
