import { mergeLexiconPatch } from "./merge";
import { EN_LEXICON } from "./en";

export const FR_LEXICON = mergeLexiconPatch(EN_LEXICON, {
  priceCeiling: ["moins de", "sous", "max"],
  placeMarkers: ["à", "dans", "pres de", "pres de", "near", "in"],
  nearMe: ["près de moi", "near me"],
  serviceSynonyms: { ongles: "nails", manucure: "nails" },
});