import { formatInTimeZone } from "date-fns-tz";
import { addDays, nextDay } from "date-fns";
import type { ParseCategoryInput, ParsedSearchParts } from "./search-intent-types";
import type { SearchLexicon } from "./lexicons/types";
import { getLexiconsForParsing } from "./lexicons/registry";
import {
  normalizeSearchText,
  parseMoneyAmount,
  stripLocativePrefix,
} from "./normalize-text";

export interface ParseSearchTextOptions {
  categories: ParseCategoryInput[];
  now?: Date;
  timezone?: string;
  currency?: string;
  locale?: string;
  tenantDefaultLang?: string;
}

function allPhrases(lexicons: SearchLexicon[], key: keyof Pick<SearchLexicon, "priceCeiling" | "placeMarkers" | "filler">): string[] {
  const set = new Set<string>();
  for (const L of lexicons) {
    for (const p of L[key]) set.add(p.toLowerCase());
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function buildCategoryIndex(categories: ParseCategoryInput[], lexicons: SearchLexicon[]) {
  const entries: Array<{ slug: string; sub?: string; terms: string[] }> = [];
  for (const cat of categories) {
    const terms = new Set<string>([cat.slug, cat.name.toLowerCase()]);
    if (cat.name_i18n) {
      for (const v of Object.values(cat.name_i18n)) {
        if (v) terms.add(v.toLowerCase());
      }
    }
    for (const L of lexicons) {
      for (const [syn, slug] of Object.entries(L.serviceSynonyms)) {
        if (slug === cat.slug) terms.add(syn.toLowerCase());
      }
    }
    entries.push({ slug: cat.slug, terms: [...terms] });
    for (const sub of cat.subcategories ?? []) {
      const subTerms = new Set([sub.slug, sub.name.toLowerCase(), ...terms]);
      entries.push({ slug: cat.slug, sub: sub.slug, terms: [...subTerms] });
    }
  }
  return entries;
}

function matchCategory(
  text: string,
  index: ReturnType<typeof buildCategoryIndex>,
): { slug: string; sub?: string; label: string } | { choices: Array<{ slug: string; label: string }> } | null {
  const hits: Array<{ slug: string; sub?: string; label: string; len: number }> = [];
  for (const e of index) {
    for (const term of e.terms) {
      if (term.length < 3) continue;
      const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      if (re.test(text)) {
        hits.push({
          slug: e.slug,
          sub: e.sub,
          label: term,
          len: term.length,
        });
      }
    }
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => b.len - a.len);
  const top = hits[0];
  const tied = hits.filter((h) => h.len === top.len && h.slug !== top.slug);
  if (tied.length > 0) {
    const choices = [...new Map([top, ...tied].map((h) => [h.slug, { slug: h.slug, label: h.label }])).values()];
    if (choices.length > 1) return { choices };
  }
  return { slug: top.slug, sub: top.sub, label: top.label };
}

function extractPlace(text: string, lexicons: SearchLexicon[]): string | undefined {
  const markers = allPhrases(lexicons, "placeMarkers");
  const lower = text.toLowerCase();
  for (const m of markers) {
    const idx = lower.indexOf(m);
    if (idx < 0) continue;
    let rest = text.slice(idx + m.length).trim();
    rest = rest.replace(/^[,.:\s]+/, "");
    const stopRe =
      /\b(under|below|over|ngaphansi|onder|moins|tomorrow|morning|afternoon|for|r\s*\d+)\b/i;
    const stop = rest.search(stopRe);
    if (stop > 0) rest = rest.slice(0, stop);
    rest = rest.split(/[,;]/)[0]?.trim() ?? rest;
    if (rest.length >= 2) {
      const prefixes = lexicons.flatMap((L) => L.locativePrefixes ?? []);
      return stripLocativePrefix(rest, [...new Set(prefixes)]);
    }
  }
  return undefined;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array(n + 1).fill(0);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      dp[j] =
        a[i - 1] === b[j - 1]
          ? prev
          : 1 + Math.min(prev, dp[j - 1], dp[j]);
      prev = temp;
    }
  }
  return dp[n];
}

function fuzzyCategoryTerm(token: string, term: string): boolean {
  if (token === term) return true;
  const dist = levenshtein(token, term);
  if (term.length >= 7) return dist <= 2;
  if (term.length >= 4) return dist <= 1;
  return false;
}

export function parseSearchText(raw: string, options: ParseSearchTextOptions): ParsedSearchParts {
  const locale = options.locale ?? "en";
  const timezone = options.timezone ?? "Africa/Johannesburg";
  const currency = options.currency ?? "ZAR";
  const now = options.now ?? new Date();
  const lexicons = getLexiconsForParsing(locale, options.tenantDefaultLang ?? "en");
  const normalized = normalizeSearchText(raw, locale);
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const totalTokens = Math.max(tokens.length, 1);

  const parts: ParsedSearchParts = {
    coverage: 0,
    interpreted: false,
  };
  let consumed = 0;

  const catIndex = buildCategoryIndex(options.categories, lexicons);
  const catMatch = matchCategory(normalized, catIndex);
  if (catMatch && "choices" in catMatch) {
    parts.categoryChoices = catMatch.choices;
    consumed += 1;
  } else if (catMatch && "slug" in catMatch) {
    parts.categorySlug = catMatch.slug;
    if (catMatch.sub) parts.subcategorySlug = catMatch.sub;
    consumed += 1;
  } else {
    for (const token of tokens) {
      for (const e of catIndex) {
        for (const term of e.terms) {
          if (term.length >= 4 && fuzzyCategoryTerm(token, term)) {
            parts.categorySlug = e.slug;
            if (e.sub) parts.subcategorySlug = e.sub;
            consumed += 1;
            break;
          }
        }
      }
    }
  }

  for (const L of lexicons) {
    for (const phrase of L.nearMe) {
      if (normalized.includes(phrase.toLowerCase())) {
        parts.nearMe = true;
        consumed += 1;
        break;
      }
    }
  }

  for (const L of lexicons) {
    for (const phrase of L.atHome) {
      if (normalized.includes(phrase.toLowerCase())) {
        parts.atHome = true;
        consumed += 1;
        break;
      }
    }
  }

  const ceilingWords = lexicons.flatMap((L) => L.priceCeiling);
  const floorWords = lexicons.flatMap((L) => L.priceFloor);
  if (lexicons.some((L) => L.cheapest.some((c) => normalized.includes(c)))) {
    parts.sortBy = "price_low";
    consumed += 1;
  }
  if (lexicons.some((L) => L.closest.some((c) => normalized.includes(c)))) {
    parts.sortBy = "distance";
    consumed += 1;
  }
  if (lexicons.some((L) => L.best.some((c) => normalized.includes(c)))) {
    parts.sortBy = "rating";
    consumed += 1;
  }

  const starMatch = normalized.match(/(\d)\s*\+?\s*(stars?)/);
  if (starMatch) {
    parts.ratingMin = Number(starMatch[1]);
    consumed += 1;
  }

  for (const w of ceilingWords) {
    const re = new RegExp(`${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*([\\dr$€£,.\\s]+)`, "i");
    const m = normalized.match(re);
    if (m) {
      const amt = parseMoneyAmount(m[1], currency);
      if (amt) {
        parts.priceMax = amt.amount;
        parts.assumedForeignCurrency = amt.foreignSymbol;
        consumed += 1;
        break;
      }
    }
  }
  const priceInline = normalized.match(/\b(?:r|zar)\s*(\d+)\b/i);
  if (!parts.priceMax && priceInline) {
    parts.priceMax = Number(priceInline[1]);
    consumed += 1;
  }

  for (const w of floorWords) {
    const re = new RegExp(`${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*([\\dr$€£,.\\s]+)`, "i");
    const m = normalized.match(re);
    if (m) {
      const amt = parseMoneyAmount(m[1], currency);
      if (amt) {
        parts.priceMin = amt.amount;
        consumed += 1;
        break;
      }
    }
  }

  if (!parts.nearMe && !parts.atHome) {
    const place = extractPlace(raw, lexicons);
    if (place) {
      parts.placeText = place;
      consumed += 1;
    }
  }

  for (const L of lexicons) {
    if (L.today.some((p) => normalized.includes(p))) {
      parts.date = formatInTimeZone(now, timezone, "yyyy-MM-dd");
      consumed += 1;
      break;
    }
    if (L.tomorrow.some((p) => normalized.includes(p))) {
      parts.date = formatInTimeZone(addDays(now, 1), timezone, "yyyy-MM-dd");
      consumed += 1;
      break;
    }
    if (L.morning.some((p) => normalized.includes(p))) {
      parts.timePreference = "morning";
      consumed += 1;
    } else if (L.afternoon.some((p) => normalized.includes(p))) {
      parts.timePreference = "afternoon";
      consumed += 1;
    } else if (L.evening.some((p) => normalized.includes(p))) {
      parts.timePreference = "evening";
      consumed += 1;
    }
    for (const [name, dayIndex] of Object.entries(L.weekdays)) {
      if (normalized.includes(name)) {
        const d = nextDay(now, dayIndex as 0 | 1 | 2 | 3 | 4 | 5 | 6);
        parts.date = formatInTimeZone(d, timezone, "yyyy-MM-dd");
        consumed += 1;
        break;
      }
    }
  }

  let residual = normalized;
  const fillers = lexicons.flatMap((L) => L.filler);
  for (const f of fillers.sort((a, b) => b.length - a.length)) {
    residual = residual.replace(new RegExp(f, "gi"), " ");
  }
  residual = residual.replace(/\s+/g, " ").trim();

  parts.coverage = Math.min(1, consumed / totalTokens);
  const hasConstraint =
    parts.nearMe ||
    parts.placeText ||
    parts.priceMin != null ||
    parts.priceMax != null ||
    parts.atHome ||
    parts.date ||
    parts.timePreference ||
    parts.ratingMin != null ||
    parts.sortBy;

  parts.interpreted = Boolean(hasConstraint && (parts.categorySlug || parts.nearMe || parts.placeText));
  if (parts.interpreted && residual && residual.length > 2 && !parts.categorySlug) {
    parts.residualQ = residual.slice(0, 80);
  }

  return parts;
}