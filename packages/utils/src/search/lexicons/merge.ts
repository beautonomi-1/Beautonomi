import type { SearchLexicon } from "./types";

export function mergeLexiconPatch(base: SearchLexicon, patch: Partial<SearchLexicon>): SearchLexicon {
  return {
    ...base,
    ...patch,
    priceCeiling: patch.priceCeiling ?? base.priceCeiling,
    priceFloor: patch.priceFloor ?? base.priceFloor,
    priceBetween: patch.priceBetween ?? base.priceBetween,
    cheapest: patch.cheapest ?? base.cheapest,
    currencyWords: patch.currencyWords ?? base.currencyWords,
    placeMarkers: patch.placeMarkers ?? base.placeMarkers,
    nearMe: patch.nearMe ?? base.nearMe,
    atHome: patch.atHome ?? base.atHome,
    today: patch.today ?? base.today,
    tonight: patch.tonight ?? base.tonight,
    tomorrow: patch.tomorrow ?? base.tomorrow,
    thisWeekend: patch.thisWeekend ?? base.thisWeekend,
    weekdays: { ...base.weekdays, ...patch.weekdays },
    morning: patch.morning ?? base.morning,
    afternoon: patch.afternoon ?? base.afternoon,
    evening: patch.evening ?? base.evening,
    afterTime: patch.afterTime ?? base.afterTime,
    beforeTime: patch.beforeTime ?? base.beforeTime,
    stars: patch.stars ?? base.stars,
    best: patch.best ?? base.best,
    closest: patch.closest ?? base.closest,
    filler: patch.filler ?? base.filler,
    serviceSynonyms: { ...base.serviceSynonyms, ...patch.serviceSynonyms },
    locativePrefixes: patch.locativePrefixes ?? base.locativePrefixes,
  };
}