const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Plain list previews; reading surfaces retain the original field value. */
export function textPreview(value: string, limit: number) {
  const text = value.replace(/\s+/g, ' ').trim();
  let count = 0;
  for (const part of graphemes.segment(text)) {
    if (count++ === limit) return text.slice(0, part.index).trimEnd() + '…';
  }
  return text;
}
