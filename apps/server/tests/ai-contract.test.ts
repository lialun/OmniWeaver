import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { platformToolContract } from '../../../scripts/ai-contract.ts';
test('all public tools retain the reviewed schemas, effects and guidance', async () => {
  const baseline = JSON.parse(
    await readFile(new URL('fixtures/ai-tools.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(
    platformToolContract(),
    baseline,
    'Intentional tool changes must update the reviewed fixture via npm run ai:contract:update',
  );
});
