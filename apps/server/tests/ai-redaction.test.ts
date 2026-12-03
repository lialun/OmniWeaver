import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactData } from '../src/ai/redaction.ts';
test('structured values columns survive while login values and credentials stay redacted', () => {
  assert.deepEqual(redact({ values: { customCredential: 'hidden' } }), {
    values: '[redacted]',
  });
  assert.deepEqual(
    redactData({
      values: [{ value: 4, password: 'hidden' }],
      token: 'hidden',
      text: 'Bearer hidden',
    }),
    {
      values: [{ value: 4, password: '[redacted]' }],
      token: '[redacted]',
      text: 'Bearer [redacted]',
    },
  );
  assert.equal(redactData('private-key', ['private-key']), '[redacted]');
});
