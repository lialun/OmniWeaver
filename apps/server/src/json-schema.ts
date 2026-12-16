import type { Ajv } from 'ajv';
import { z } from 'zod';

// These assertions are shared by bounded data contracts and native MCP Schema.
// Keep exact decimals and linear structural equality without changing JSON data.
const uniqueArray = z.fromJSONSchema({ type: 'array', uniqueItems: true });

export function configureJsonAssertions(
  validator: Pick<Ajv, 'addKeyword' | 'removeKeyword'>,
): void {
  validator.removeKeyword('multipleOf').addKeyword({
    keyword: 'multipleOf',
    type: 'number',
    schemaType: 'number',
    errors: false,
    compile: (divisor: number) => {
      if (!Number.isFinite(divisor) || divisor <= 0)
        throw new Error('Invalid multipleOf');
      const number = z.number().multipleOf(divisor);
      return (value: unknown) => number.safeParse(value).success;
    },
  });
  validator.removeKeyword('uniqueItems').addKeyword({
    keyword: 'uniqueItems',
    type: 'array',
    schemaType: 'boolean',
    errors: false,
    compile: (enabled: boolean) =>
      enabled
        ? (value: unknown) => uniqueArray.safeParse(value).success
        : () => true,
  });
}
