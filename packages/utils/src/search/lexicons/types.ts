export interface SearchLexicon {
  priceCeiling: string[];
  priceFloor: string[];
  priceBetween: string[];
  cheapest: string[];
  currencyWords: string[];
  placeMarkers: string[];
  nearMe: string[];
  atHome: string[];
  today: string[];
  tonight: string[];
  tomorrow: string[];
  thisWeekend: string[];
  weekdays: Record<string, number>;
  morning: string[];
  afternoon: string[];
  evening: string[];
  afterTime: string[];
  beforeTime: string[];
  stars: string[];
  best: string[];
  closest: string[];
  filler: string[];
  serviceSynonyms: Record<string, string>;
  /** Bantu-style locative prefixes to strip before geocoding */
  locativePrefixes?: string[];
}