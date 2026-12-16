import type { Field, Value } from './topic-reader';

/** Keep one prose/Markdown block per declared format, preferring the summary. */
export function distinctReadingFields(
  fields: Field[],
  values: Value,
  summary?: string,
): Field[] {
  const preferred = fields.find((field) => field.key === summary);
  const selected = new Set<Field>();
  const seen = new Set<string>();
  for (const field of preferred ? [preferred, ...fields] : fields) {
    const value = values[field.key];
    if (
      typeof value !== 'string' ||
      !['prose', 'markdown'].includes(field.format ?? '')
    ) {
      selected.add(field);
      continue;
    }
    // Interior whitespace, letter case and punctuation can change meaning.
    const key = JSON.stringify([
      field.format,
      value.replace(/\r\n?/g, '\n').trim(),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    selected.add(field);
  }
  return fields.filter((field) => selected.has(field));
}
