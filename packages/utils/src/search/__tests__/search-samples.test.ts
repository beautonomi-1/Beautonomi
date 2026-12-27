import { describe, expect, it } from "vitest";
import { parseSearchText } from "../parse-search-text";
import { shouldInterpret } from "../should-interpret";
import {
  SEARCH_SAMPLE_MAX_GRAPHEMES,
  buildSearchSamples,
  formatSamplePrice,
  graphemeLength,
  isUsableSampleCoordinate,
  medianNumber,
  roundSamplePriceCeiling,
  shortenPlaceLabel,
} from "../search-samples";

const parseCategories = [
  { id: "1", slug: "nails", name: "Nails" },
  { id: "2", slug: "braids", name: "Braids" },
  { id: "3", slug: "lashes", name: "Lashes" },
];

describe("search sample helpers", () => {
  it("shortens a comma-separated place to the locality", () => {
    expect(shortenPlaceLabel("Pinelands, Cape Town, South Africa")).toBe("Pinelands");
  });

  it("rounds a median price up to a nearby ceiling", () => {
    expect(roundSamplePriceCeiling(120)).toBe(150);
    expect(roundSamplePriceCeiling(150)).toBe(150);
    expect(roundSamplePriceCeiling(40)).toBe(50);
  });

  it("computes a median from nearby offering prices", () => {
    expect(medianNumber([80, 200, 150])).toBe(150);
    expect(medianNumber([100, 200])).toBe(150);
  });

  it("rejects the 0,0 placeholder coordinate", () => {
    expect(isUsableSampleCoordinate(0, 0)).toBe(false);
    expect(isUsableSampleCoordinate(-33.93, 18.42)).toBe(true);
  });

  it("formats a round price in the tenant currency", () => {
    expect(formatSamplePrice(150, "ZAR", "en-ZA")).toMatch(/150/);
  });
});

describe("buildSearchSamples", () => {
  it("builds parseable samples from nearby facts", () => {
    const samples = buildSearchSamples({
      categories: [
        { slug: "nails", name: "Nails", offeringCount: 12, medianPrice: 140, hasAtHome: false },
        { slug: "braids", name: "Braids", offeringCount: 8, medianPrice: 280, hasAtHome: true },
        { slug: "lashes", name: "Lashes", offeringCount: 5, medianPrice: 220, hasAtHome: true },
      ],
      place: "Pinelands, Cape Town",
      currency: "ZAR",
      locale: "en",
      formatLocale: "en-ZA",
      parseCategories,
      timezone: "Africa/Johannesburg",
    });

    expect(samples.length).toBeGreaterThanOrEqual(2);
    expect(samples[0]).toMatch(/Nails in Pinelands under/i);
    for (const sample of samples) {
      expect(graphemeLength(sample)).toBeLessThanOrEqual(SEARCH_SAMPLE_MAX_GRAPHEMES);
      expect(shouldInterpret(sample)).toBe(true);
      const parsed = parseSearchText(sample, {
        categories: parseCategories,
        locale: "en",
        currency: "ZAR",
        timezone: "Africa/Johannesburg",
      });
      expect(parsed.interpreted).toBe(true);
      expect(parsed.categorySlug).toBeTruthy();
    }
    expect(samples.some((s) => /at home/i.test(s) && parseSearchText(s, { categories: parseCategories, locale: "en" }).placeText)).toBe(false);
  });

  it("falls back to near-me phrasing when locality is missing", () => {
    const samples = buildSearchSamples({
      categories: [{ slug: "nails", name: "Nails", offeringCount: 4, medianPrice: 90, hasAtHome: false }],
      place: null,
      currency: "ZAR",
      locale: "en",
      formatLocale: "en-ZA",
      parseCategories,
    });
    expect(samples[0]).toMatch(/near me/i);
    expect(samples.every((s) => shouldInterpret(s))).toBe(true);
  });
});
