/** Bound an explicit preview by UTF-16 length without splitting a source
 * character. This does not normalize or repair the original data. */
export function textPrefix(text: string, maxCharacters: number): string {
  let end = Math.max(0, Math.min(text.length, Math.trunc(maxCharacters)));
  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
  return text.slice(0, end);
}

/** Exact known values and their URI/form representations, with no field/prose heuristics.
 * Build once for the current host-owned set; callers still own clipping and lifetime. */
export function createSecretMask(
  secrets: Iterable<string>,
): (text: string) => string {
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = new Set<string>();
  for (const secret of [...new Set(secrets)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)) {
    patterns.add(escape(secret));
    try {
      for (const value of new Set([
        encodeURIComponent(secret),
        new URLSearchParams({ v: secret }).toString().slice(2),
      ])) {
        if (value === secret) continue;
        const pattern = escape(value).replace(/%[0-9A-F]{2}/g, (part) =>
          part.replace(/[A-F]/g, (hex) => `[${hex.toLowerCase()}${hex}]`),
        );
        patterns.add(pattern);
      }
    } catch {
      // Malformed code units have no URI representation; mask their exact raw value.
    }
  }
  if (!patterns.size) return (text) => text;
  // One pass prefers complete echoes and cannot remask a replacement's text.
  // Consume an existing marker as a whole when diagnostics cross owners again.
  const expression = new RegExp(
    [...patterns].sort((a, b) => b.length - a.length).join('|') +
      '|\\[redacted\\]',
    'g',
  );
  return (text) => text.replace(expression, '[redacted]');
}
