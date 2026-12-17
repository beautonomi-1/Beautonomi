const ARABIC_DIACRITICS = /[\u064B-\u065F\u0670]/g;

export function foldLatinDiacritics(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "");
}

export function normalizeArabicText(text: string): string {
  return text
    .replace(ARABIC_DIACRITICS, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/،/g, ",");
}

export function mapDigitsToAscii(text: string): string {
  return text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u0966-\u096F]/g, (d) => String(d.charCodeAt(0) - 0x0966));
}

export function normalizeSearchText(text: string, locale: string): string {
  let out = text.normalize("NFKC");
  out = mapDigitsToAscii(out);
  const base = locale.split("-")[0] ?? "en";
  if (base === "ar") {
    out = normalizeArabicText(out);
  } else if (/^[a-z]{2}$/i.test(base) && base !== "tr") {
    out = foldLatinDiacritics(out);
  }
  return out.toLocaleLowerCase(locale);
}

/** Extract first plausible money amount from fragment. */
export function parseMoneyAmount(fragment: string, tenantCurrency: string): { amount: number; foreignSymbol: boolean } | null {
  const cleaned = fragment.replace(/\s/g, "");
  const m =
    cleaned.match(/^(?:r|zar|usd|eur|gbp)?(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+)$/i) ??
    cleaned.match(/^(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+)(?:r|zar)?$/i);
  if (!m) return null;
  let numStr = m[1].replace(/\s/g, "");
  if (numStr.includes(",") && numStr.includes(".")) {
    numStr = numStr.replace(/\./g, "").replace(",", ".");
  } else if (numStr.includes(",")) {
    const parts = numStr.split(",");
    if (parts[parts.length - 1].length === 2) numStr = parts.join(".");
    else numStr = parts.join("");
  } else if (numStr.includes(".")) {
    const parts = numStr.split(".");
    if (parts[parts.length - 1].length === 3 && parts.length > 1) numStr = parts.join("");
  }
  const amount = Math.round(Number(numStr));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const foreignSymbol = /\$|€|£/i.test(fragment) && tenantCurrency !== "USD" && tenantCurrency !== "EUR";
  return { amount, foreignSymbol: foreignSymbol };
}

export function stripLocativePrefix(place: string, prefixes?: string[]): string {
  let p = place.trim();
  if (!prefixes?.length) return p;
  for (const pref of prefixes) {
    if (p.toLowerCase().startsWith(pref.toLowerCase()) && p.length > pref.length + 2) {
      p = p.slice(pref.length);
      break;
    }
  }
  return p.trim();
}