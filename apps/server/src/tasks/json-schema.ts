import { z } from 'zod';
import { Ajv } from 'ajv';
import { CollectionError } from '@omniweaver/collector-engine';
import { configureJsonAssertions } from '../json-schema.ts';

// A deliberately bounded JSON Schema vocabulary, shared by node contracts and
// user tables. Unknown keywords fail rather than silently weakening validation.
export const jsonSchema = z.union([
  z.boolean(),
  z.record(z.string(), z.json()),
]);
const keywords = new Set([
  'type',
  'title',
  'description',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
]);
const validator = new Ajv({
  // inspect below owns the existing bounded schema vocabulary and its limits.
  // Do not add stricter meta-schema rules (for example rejecting duplicate enums).
  validateSchema: false,
  strict: false,
  strictNumbers: true,
  ownProperties: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  logger: false,
});
configureJsonAssertions(validator);
export function compileJsonSchema(input: unknown) {
  let count = 0;
  function inspect(value: unknown, depth = 0) {
    if (++count > 256 || depth > 12) throw new Error('limit');
    if (typeof value === 'boolean') return;
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('schema');
    for (const [key, child] of Object.entries(value)) {
      if (!keywords.has(key)) throw new Error('keyword');
      if (key === 'type') {
        const types = Array.isArray(child) ? child : [child];
        if (
          !types.length ||
          new Set(types).size !== types.length ||
          types.some(
            (t) =>
              typeof t !== 'string' ||
              ![
                'object',
                'array',
                'string',
                'number',
                'integer',
                'boolean',
                'null',
              ].includes(String(t)),
          )
        )
          throw new Error('type');
      }
      if (['title', 'description'].includes(key) && typeof child !== 'string')
        throw new Error('text');
      if (
        key === 'required' &&
        (!Array.isArray(child) ||
          child.some((k) => typeof k !== 'string') ||
          new Set(child).size !== child.length)
      )
        throw new Error('required');
      if (key === 'enum' && (!Array.isArray(child) || !child.length))
        throw new Error('enum');
      if (key === 'uniqueItems' && typeof child !== 'boolean')
        throw new Error('boolean');
      if (
        [
          'minimum',
          'maximum',
          'exclusiveMinimum',
          'exclusiveMaximum',
          'multipleOf',
          'minLength',
          'maxLength',
          'minItems',
          'maxItems',
          'minProperties',
          'maxProperties',
        ].includes(key)
      ) {
        if (typeof child !== 'number' || !Number.isFinite(child))
          throw new Error('number');
        if (key === 'multipleOf' && child <= 0) throw new Error('multiple');
        if (
          /^(min|max)(Length|Items|Properties)$/.test(key) &&
          (!Number.isInteger(child) || child < 0)
        )
          throw new Error('bound');
      }
      if (key === 'properties') {
        if (!child || typeof child !== 'object' || Array.isArray(child))
          throw new Error('properties');
        for (const [name, schema] of Object.entries(child)) {
          if (['__proto__', 'prototype', 'constructor'].includes(name))
            throw new Error('property');
          inspect(schema, depth + 1);
        }
      } else if (['items', 'additionalProperties', 'not'].includes(key))
        inspect(child, depth + 1);
      else if (['anyOf', 'oneOf', 'allOf'].includes(key)) {
        if (!Array.isArray(child) || !child.length) throw new Error('array');
        child.forEach((s) => inspect(s, depth + 1));
      }
    }
  }
  try {
    const encoded = JSON.stringify(input);
    if (typeof encoded !== 'string' || encoded.length > 32_768)
      throw new Error('limit');
    inspect(input);
    if (input === true) return z.unknown();
    if (input === false) return z.never();
    const schema: Record<string, unknown> = JSON.parse(encoded);
    try {
      const validate = validator.compile<unknown>(schema);
      return z.custom<unknown>((value) => validate(value) === true);
    } finally {
      // Keep only validators owned by callers, not every historical schema object.
      validator.removeSchema(schema);
    }
  } catch {
    throw new CollectionError(
      'DATA_SCHEMA_INVALID',
      '数据结构定义无效或使用了不支持的 JSON Schema 关键字，请读取 tables_contract。',
    );
  }
}
export function validateJson(
  schema: unknown,
  value: unknown,
  code = 'DATA_ROW_INVALID',
) {
  if (!compileJsonSchema(schema).safeParse(value).success)
    throw new CollectionError(
      code,
      '数据不符合声明的结构；请检查字段类型、必填字段和取值范围。',
    );
}
export function jsonPath(value: unknown, path = ''): unknown {
  if (!path) return value;
  let current = value;
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key))
      return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
