import { describe, expect, it } from "vitest";
import { parseSearchText } from "../parse-search-text";

const categories = [
  {
    id: "1",
    slug: "nails",
    name: "Nails",
    subcategories: [{ id: "s1", slug: "manicure", name: "Manicure", category_id: "1" }],
  },
];

describe("parseSearchText", () => {
  it("parses Pinelands sentence", () => {
    const r = parseSearchText("nails in Pinelands, Cape Town under R150", {
      categories,
      locale: "en",
      currency: "ZAR",
      timezone: "Africa/Johannesburg",
    });
    expect(r.categorySlug).toBe("nails");
    expect(r.priceMax).toBe(150);
    expect(r.placeText).toMatch(/pinelands/i);
    expect(r.interpreted).toBe(true);
  });

  it("parses near me", () => {
    const r = parseSearchText("nails near me", { categories, locale: "en" });
    expect(r.nearMe).toBe(true);
    expect(r.categorySlug).toBe("nails");
  });

  it("does not treat at-home phrases as a place", () => {
    const r = parseSearchText("nails at home", { categories, locale: "en" });
    expect(r.atHome).toBe(true);
    expect(r.placeText).toBeUndefined();
    expect(r.categorySlug).toBe("nails");
    expect(r.interpreted).toBe(true);
  });

  it("still extracts a real place after at", () => {
    const r = parseSearchText("nails at Sandton", { categories, locale: "en" });
    expect(r.atHome).toBeFalsy();
    expect(r.placeText).toMatch(/sandton/i);
  });
});