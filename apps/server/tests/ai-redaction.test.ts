import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactData } from '../src/ai/redaction.ts';
test('structured values columns survive while login values and credentials stay redacted', () => {
  assert.deepEqual(redact({ values: { customCredential: 'hidden' } }), {
    values: '[redacted]',
  });
  assert.deepEqual(
    redactData(
      {
        values: [{ value: 4, password: 'hidden' }],
        token: 'hidden',
        text: 'Bearer hidden',
      },
      ['hidden'],
    ),
    {
      values: [{ value: 4, password: '[redacted]' }],
      token: '[redacted]',
      text: 'Bearer [redacted]',
    },
  );
  assert.equal(redactData('private-key', ['private-key']), '[redacted]');
});

test('business fields and text stay opaque while explicitly known secrets still include keys', () => {
  const value = {
    token: 42,
    secret: false,
    values: ['public'],
    note: 'Bearer bonds are debt securities.',
  };
  assert.deepEqual(redactData(value), value);
  assert.deepEqual(
    redact({ token: 'unknown-private', text: 'Bearer unknown-private' }),
    { token: '[redacted]', text: 'Bearer [redacted]' },
  );
  assert.deepEqual(
    redactData({ 'known-private': 'known-private', token: 42 }, [
      'known-private',
    ]),
    { '[redacted]': '[redacted]', token: 42 },
  );
  assert.deepEqual(
    redactData(
      { at: new Date('2026-12-07T00:00:00.000Z'), omitted: undefined },
      ['not-present'],
    ),
    { at: '2026-12-07T00:00:00.000Z' },
  );
});

test('known credentials stay protected in URI/form representations without treating business names as credentials', () => {
  const secret = 'known private+/=';
  const value = {
    token: 42,
    url:
      'https://fixture.example/?token=' +
      encodeURIComponent(secret).toLowerCase(),
    form: new URLSearchParams({ token: secret }).toString(),
    raw: secret,
  };
  assert.deepEqual(redactData(value, [secret]), {
    token: 42,
    url: 'https://fixture.example/?token=[redacted]',
    form: 'token=[redacted]',
    raw: '[redacted]',
  });
  assert.deepEqual(redactData({ broken: '\ud800' }, ['\ud800']), {
    broken: '[redacted]',
  });
  assert.equal(
    redactData('long-private-value', ['long', 'long-private-value']),
    '[redacted]',
  );
});
