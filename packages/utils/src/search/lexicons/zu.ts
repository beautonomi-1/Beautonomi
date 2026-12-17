import { mergeLexiconPatch } from "./merge";
import { EN_LEXICON } from "./en";

export const ZU_LEXICON = mergeLexiconPatch(EN_LEXICON, {
  priceCeiling: ["ngaphansi", "ngaphansi kuka", "under"],
  placeMarkers: ["e", "eduze", "kwa", "ku", "in", "near"],
  nearMe: ["eduze kwami", "near me"],
  currencyWords: ["r", "randi", "rand"],
  locativePrefixes: ["e", "kwa", "ku", "mu", "ka"],
  serviceSynonyms: { izipikili: "nails", naels: "nails" },
});