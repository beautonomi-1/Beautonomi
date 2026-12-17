import { mergeLexiconPatch } from "./merge";
import { EN_LEXICON } from "./en";

export const AF_LEXICON = mergeLexiconPatch(EN_LEXICON, {
  priceCeiling: ["onder", "minder as", "max", "vir"],
  placeMarkers: ["in", "naby", "by"],
  nearMe: ["naby my", "near me"],
  currencyWords: ["r", "zar", "rand"],
  serviceSynonyms: { naels: "nails", nael: "nails" },
});