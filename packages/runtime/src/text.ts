/** Bound an explicit preview by UTF-16 length without splitting a source
 * character. This does not normalize or repair the original data. */
export function textPrefix(text: string, maxCharacters: number): string {
  let end = Math.max(0, Math.min(text.length, Math.trunc(maxCharacters)));
  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
  return text.slice(0, end);
}
