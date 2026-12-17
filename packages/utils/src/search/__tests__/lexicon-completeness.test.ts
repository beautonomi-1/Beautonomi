import { describe, expect, it } from "vitest";
import { SEARCH_LEXICON_LANGS, getAllLexiconsForCompleteness } from "../lexicons/registry";

describe("search lexicons", () => {
  it("has all base languages", () => {
    const all = getAllLexiconsForCompleteness();
    for (const lang of SEARCH_LEXICON_LANGS) {
      const L = all[lang];
      expect(L).toBeDefined();
      expect(L.priceCeiling.length).toBeGreaterThan(0);
      expect(L.placeMarkers.length).toBeGreaterThan(0);
    }
  });
});