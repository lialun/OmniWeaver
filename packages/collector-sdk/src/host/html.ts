import { load } from 'cheerio';
import type { Cheerio } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { z } from 'zod';
import type { HtmlQueryOptions } from '../contracts/definitions.ts';
import { SdkError } from './errors.ts';

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_CHARS = 4 * 1024 * 1024;
const selectorSchema = z.string().min(1).max(1024);
const fieldOptions = z
  .object({
    selector: selectorSchema.optional(),
    attr: z.string().min(1).max(128).optional(),
    text: z.boolean().optional(),
    html: z.boolean().optional(),
    trim: z.boolean().optional(),
  })
  .strict();
const queryOptions = z
  .object({
    selector: selectorSchema.optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    fields: z.record(
      z.string().regex(/^[A-Za-z0-9_]{1,64}$/),
      z.union([selectorSchema, fieldOptions]),
    ),
    baseUrl: z.string().max(4096).optional(),
  })
  .strict();

function parseHtml(html: unknown): string {
  if (typeof html !== 'string' || !html)
    throw new SdkError('INVALID_HTML_ARGUMENT');
  if (Buffer.byteLength(html) > MAX_HTML_BYTES)
    throw new SdkError('HTML_INPUT_TOO_LARGE');
  return html;
}

function parseArgs<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code = 'INVALID_HTML_ARGUMENT',
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SdkError(code);
  return parsed.data;
}

function absolute(value: string, baseUrl: string | undefined): string {
  if (!baseUrl) return value;
  try {
    return new URL(value, baseUrl).href;
  } catch {
    return value;
  }
}

function textOf(node: Cheerio<AnyNode>, trim: boolean): string {
  const value = node.text();
  return trim ? value.trim() : value;
}

function fieldValue(
  row: Cheerio<AnyNode>,
  field: string | z.infer<typeof fieldOptions>,
  baseUrl: string | undefined,
): string {
  const options = typeof field === 'string' ? { selector: field } : field;
  const node = options.selector ? row.find(options.selector).first() : row;
  const trim = options.trim ?? true;
  if (options.attr) {
    const value = node.attr(options.attr) ?? '';
    return options.attr === 'href' || options.attr === 'src'
      ? absolute(value, baseUrl)
      : value;
  }
  if (options.html) return node.html() ?? '';
  return textOf(node, trim);
}

function guardSelector<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof SdkError) throw error;
    throw new SdkError('INVALID_HTML_SELECTOR');
  }
}

export function htmlQuery(
  htmlInput: unknown,
  optionsInput: unknown,
): Array<Record<string, string>> {
  const html = parseHtml(htmlInput);
  const options = parseArgs(queryOptions, optionsInput) as HtmlQueryOptions;
  if (!Object.keys(options.fields).length)
    throw new SdkError('INVALID_HTML_ARGUMENT');
  const $ = load(html);
  return guardSelector(() => {
    const rows = options.selector ? $(options.selector) : $.root();
    const limit = options.limit ?? 100;
    const result: Array<Record<string, string>> = [];
    rows.each((index, element) => {
      if (index >= limit) return false;
      const row = $(element);
      const value: Record<string, string> = {};
      for (const [name, field] of Object.entries(options.fields))
        value[name] = fieldValue(row, field, options.baseUrl);
      result.push(value);
      return undefined;
    });
    if (JSON.stringify(result).length > MAX_RESULT_CHARS)
      throw new SdkError('HTML_RESULT_TOO_LARGE');
    return result;
  });
}
