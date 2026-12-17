import type { SearchLexicon } from "./types";
import { EN_LEXICON } from "./en";
import { AF_LEXICON } from "./af";
import { ZU_LEXICON } from "./zu";
import { FR_LEXICON } from "./fr";
import { AR_LEXICON } from "./ar";

/** Base language codes from i18n registry (wave A + B). */
export const SEARCH_LEXICON_LANGS = [
  "en",
  "af",
  "zu",
  "xh",
  "st",
  "nso",
  "tn",
  "ts",
  "ve",
  "ss",
  "fr",
  "ar",
  "sw",
  "pt",
  "es",
  "de",
  "hi",
  "id",
  "tr",
  "am",
  "rw",
  "nl",
  "it",
] as const;

export type SearchLexiconLang = (typeof SEARCH_LEXICON_LANGS)[number];

const LEXICONS: Partial<Record<SearchLexiconLang, SearchLexicon>> = {
  en: EN_LEXICON,
  af: AF_LEXICON,
  zu: ZU_LEXICON,
  fr: FR_LEXICON,
  ar: AR_LEXICON,
};

function mergeLexicon(base: SearchLexicon, patch: Partial<SearchLexicon>): SearchLexicon {
  return {
    ...base,
    ...patch,
    weekdays: { ...base.weekdays, ...patch.weekdays },
    serviceSynonyms: { ...base.serviceSynonyms, ...patch.serviceSynonyms },
  };
}

/** Bantu locales share Zulu place/locative patterns as a baseline. */
const BANTU_BASE = ZU_LEXICON;

for (const code of ["xh", "st", "nso", "tn", "ts", "ve", "ss", "sw", "rw"] as SearchLexiconLang[]) {
  if (!LEXICONS[code]) {
    LEXICONS[code] = mergeLexicon(BANTU_BASE, {});
  }
}

for (const code of SEARCH_LEXICON_LANGS) {
  if (!LEXICONS[code]) {
    LEXICONS[code] = EN_LEXICON;
  }
}

export function normalizeLexiconLang(locale: string): SearchLexiconLang {
  const lower = locale.trim().toLowerCase().replace(/_/g, "-");
  const base = lower.split("-")[0] as SearchLexiconLang;
  if (SEARCH_LEXICON_LANGS.includes(base)) return base;
  return "en";
}

export function getLexicon(locale: string): SearchLexicon {
  return LEXICONS[normalizeLexiconLang(locale)] ?? EN_LEXICON;
}

export function getLexiconsForParsing(uiLocale: string, tenantDefaultLang = "en"): SearchLexicon[] {
  const primary = getLexicon(uiLocale);
  const en = EN_LEXICON;
  const tenant = getLexicon(tenantDefaultLang);
  const out: SearchLexicon[] = [primary];
  if (tenant !== primary) out.push(tenant);
  if (en !== primary && en !== tenant) out.push(en);
  return out;
}

export function getAllLexiconsForCompleteness(): Record<SearchLexiconLang, SearchLexicon> {
  return LEXICONS as Record<SearchLexiconLang, SearchLexicon>;
}