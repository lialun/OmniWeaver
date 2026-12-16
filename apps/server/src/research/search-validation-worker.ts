import { parentPort, workerData } from 'node:worker_threads';
import { Ajv } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import { configureJsonAssertions } from '../json-schema.ts';

// Fixed trusted parser code only. The remote service supplies JSON Schema and
// JSON arguments, never a module, script, environment or host capability.
const { schema, input } = workerData as {
  schema: Record<string, unknown>;
  input: unknown;
};
try {
  // Preserve the native SDK's supported dialects and 2020-12 default.
  const declared =
    typeof schema.$schema === 'string'
      ? schema.$schema.replace(/^http:/, 'https:').replace(/#$/, '')
      : 'https://json-schema.org/draft/2020-12/schema';
  const Engine =
    declared === 'https://json-schema.org/draft/2020-12/schema'
      ? Ajv2020
      : declared === 'https://json-schema.org/draft/2019-09/schema'
        ? Ajv2019
        : [
              'https://json-schema.org/draft-07/schema',
              'https://json-schema.org/draft-06/schema',
            ].includes(declared)
          ? Ajv
          : undefined;
  if (!Engine) throw new Error('Unsupported Schema dialect');
  const validator = new Engine({
    strict: false,
    validateSchema: false,
    validateFormats: true,
    allErrors: true,
    ownProperties: true,
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
    logger: false,
  });
  formats.default(validator);
  configureJsonAssertions(validator);
  const validate = validator.compile(schema);
  parentPort?.postMessage('validating');
  parentPort?.postMessage(validate(input) ? 'valid' : 'invalid');
} catch {
  // Compiler/validator errors may include the owner's arguments or schema.
  parentPort?.postMessage('schema-invalid');
}
