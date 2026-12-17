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
});