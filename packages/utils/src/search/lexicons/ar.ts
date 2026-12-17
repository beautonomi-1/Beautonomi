import { mergeLexiconPatch } from "./merge";
import { EN_LEXICON } from "./en";

export const AR_LEXICON = mergeLexiconPatch(EN_LEXICON, {
  priceCeiling: ["تحت", "أقل من", "under"],
  placeMarkers: ["في", "قرب", "بالقرب من", "in"],
  nearMe: ["بالقرب مني", "near me"],
  currencyWords: ["ر", "ريال", "r"],
});