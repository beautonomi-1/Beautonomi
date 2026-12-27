import { shouldInterpret, buildSearchSamples, parseSearchText } from "@beautonomi/utils";

describe("shouldInterpret", () => {
  it("returns false for short keyword-only queries", () => {
    expect(shouldInterpret("nails")).toBe(false);
  });

  it("returns true for multi-signal natural language", () => {
    expect(shouldInterpret("nails in Pinelands under R150")).toBe(true);
  });
});

describe("contextual search samples", () => {
  it("builds samples the parser can fulfill", () => {
    const categories = [
      { id: "1", slug: "nails", name: "Nails" },
      { id: "2", slug: "braids", name: "Braids" },
    ];
    const samples = buildSearchSamples({
      categories: [
        { slug: "nails", name: "Nails", offeringCount: 9, medianPrice: 130, hasAtHome: false },
        { slug: "braids", name: "Braids", offeringCount: 4, medianPrice: 250, hasAtHome: true },
      ],
      place: "Claremont",
      currency: "ZAR",
      locale: "en",
      formatLocale: "en-ZA",
      parseCategories: categories,
    });
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples) {
      expect(shouldInterpret(sample)).toBe(true);
      expect(parseSearchText(sample, { categories, locale: "en", currency: "ZAR" }).interpreted).toBe(true);
    }
  });
});
