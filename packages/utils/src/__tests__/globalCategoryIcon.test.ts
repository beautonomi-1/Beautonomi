import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GLOBAL_CATEGORY_ICON_CACHE_REVISION,
  LEGACY_GLOBAL_CATEGORY_ICON_PATHS,
  globalCategoryIconPathForNative,
  resolveGlobalCategoryIconUri,
  resolveLegacyGlobalCategoryIconPath,
} from "../globalCategoryIcon";

const REPO_ROOT = resolve(__dirname, "../../../..");
const WEB_PUBLIC = join(REPO_ROOT, "apps/web/public");
const MIGRATIONS_DIR = join(REPO_ROOT, "supabase/migrations");

describe("globalCategoryIcon", () => {
  it("maps legacy Beautonomi component names to image paths", () => {
    expect(resolveLegacyGlobalCategoryIconPath("BeautonomiNails")).toBe("/images/nail-art.svg");
    expect(resolveLegacyGlobalCategoryIconPath("BeautonomiMakeup")).toBe("/images/makeup.svg");
  });

  it("resolves legacy names to absolute PNG URIs for native", () => {
    const uri = resolveGlobalCategoryIconUri("BeautonomiHair", "https://app.beautonomi.com");
    expect(uri).toBe(
      `https://app.beautonomi.com/images/icons8-hair-dryer-80.png?cic_rev=${GLOBAL_CATEGORY_ICON_CACHE_REVISION}`,
    );
  });

  it("maps svg category paths to png for native clients", () => {
    expect(globalCategoryIconPathForNative("/images/braids.svg")).toBe("/images/braids.png");
    const uri = resolveGlobalCategoryIconUri("/images/braids.svg", "https://app.beautonomi.com");
    expect(uri).toContain("https://app.beautonomi.com/images/braids.png");
  });

  it("maps absolute bundled /images/ svg urls to png", () => {
    expect(globalCategoryIconPathForNative("https://app.beautonomi.com/images/wax.svg?x=1")).toBe(
      "https://app.beautonomi.com/images/wax.png?x=1",
    );
  });

  it("leaves uploaded storage svgs untouched (no png sibling exists)", () => {
    const storage = "https://proj.supabase.co/storage/v1/object/public/category-icons/custom.svg";
    expect(globalCategoryIconPathForNative(storage)).toBe(storage);
  });

  it("returns null when origin is missing for path icons", () => {
    expect(resolveGlobalCategoryIconUri("/images/braids.svg", "")).toBeNull();
  });

  it("every legacy-mapped icon has a png asset for native", () => {
    for (const path of new Set(Object.values(LEGACY_GLOBAL_CATEGORY_ICON_PATHS))) {
      const png = globalCategoryIconPathForNative(path);
      expect(existsSync(join(WEB_PUBLIC, png)), png).toBe(true);
    }
  });

  it("every category icon a migration assigns has a png asset for native", () => {
    const iconRe = /SET\s+icon\s*=\s*'(\/images\/[^']+)'/gi;
    const paths = new Set<string>();
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (!file.endsWith(".sql") || !/categor/i.test(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      if (!/global_service_categories/i.test(sql)) continue;
      for (const m of sql.matchAll(iconRe)) paths.add(m[1]!);
    }
    expect(paths.size).toBeGreaterThan(0);
    for (const path of paths) {
      const png = globalCategoryIconPathForNative(path);
      expect(existsSync(join(WEB_PUBLIC, png)), png).toBe(true);
    }
  });
});
