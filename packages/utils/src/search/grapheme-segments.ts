/** Split string into grapheme clusters for typing animation. */
type GraphemeSegmenter = {
  segment(input: string): Iterable<{ segment: string }>;
};

export function graphemeSegments(text: string): string[] {
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (locales?: string, options?: { granularity: "grapheme" }) => GraphemeSegmenter;
    }
  ).Segmenter;
  if (typeof SegmenterCtor === "function") {
    const seg = new SegmenterCtor(undefined, { granularity: "grapheme" });
    return [...seg.segment(text)].map((s) => s.segment);
  }
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    let j = i + (cp > 0xffff ? 2 : 1);
    while (j < text.length) {
      const n = text.codePointAt(j)!;
      if (n === 0xfe00 || (n >= 0x0300 && n <= 0x036f) || n === 0x200d || n === 0x093c) {
        j += n > 0xffff ? 2 : 1;
      } else break;
    }
    out.push(text.slice(i, j));
    i = j;
  }
  return out;
}