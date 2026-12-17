/** True when the query should go through NL interpret (not plain keyword search). */
export function shouldInterpret(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return false;

  const lower = trimmed.toLowerCase();

  const price =
    /\b(under|below|less than|max|up to|over|above|from|between|cheapest|ngaphansi|onder|moins|unter|menos de|menor que)\b/i.test(
      lower,
    ) || /\b(r\s*\d+|zar\s*\d+|\$\s*\d+|€\s*\d+|\d+\s*(rand|zar|r))\b/i.test(lower);

  const place =
    /\b(in|near|around|at|à|en|in der|e[\w-]+|kwa[\w-]+|eduze|karibu)\b/i.test(lower) ||
    /\bnear\s+me\b/i.test(lower);

  const nearMe = /\b(near me|nearby|close to me|by me)\b/i.test(lower);

  const time =
    /\b(today|tonight|tomorrow|morning|afternoon|evening|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(
      lower,
    ) || /\bafter\s+\d/i.test(lower);

  const atHome = /\b(at home|at my place|mobile|house call|at-home)\b/i.test(lower);

  const rating = /\b(\d\s*\+?\s*stars?|best rated|top rated|best)\b/i.test(lower);

  const sort = /\b(closest|cheapest)\b/i.test(lower);

  return price || place || nearMe || time || atHome || rating || sort;
}