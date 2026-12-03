import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskSecret, isMaskedSecret } from '../src/auth/service.ts';

test('a cookie header is masked as one string', () => {
  const header = 'xq_a_token=7720abcdef1234567890; u=1102105103; device_id=abc';
  const masked = maskSecret(header);
  assert.equal(masked, `${header.slice(0, 4)}****${header.slice(-4)}`);
  assert.equal(masked.startsWith('xq_a'), true);
  assert.equal(masked.includes('u=1102105103'), false);
});

test('a browser cookie array is masked as one string too', () => {
  const json = JSON.stringify([
    { name: 'xq_a_token', value: 'secret-token-value', domain: 'xueqiu.com' },
  ]);
  assert.equal(maskSecret(json), `${json.slice(0, 4)}****${json.slice(-4)}`);
});

test('short secrets never reveal characters', () => {
  assert.equal(maskSecret('abc'), '••••••••');
  assert.equal(maskSecret('12345678'), '••••••••');
});

test('a long token keeps only its first and last four characters', () => {
  assert.equal(maskSecret('ghp_1234567890abcdef'), 'ghp_****cdef');
});

test('a mask preview is recognised as unusable input', () => {
  const header = 'xq_a_token=7720abcdef1234567890; u=1102105103; device_id=abc';
  assert.equal(isMaskedSecret(maskSecret(header)), true);
  assert.equal(isMaskedSecret('••••••••'), true);
  assert.equal(isMaskedSecret(header), false);
  // A real credential is never exactly 4 + 4 stars + 4 characters.
  assert.equal(isMaskedSecret('abcd****wxyz'), true);
  assert.equal(isMaskedSecret('abcd****wxyz1'), false);
});

test('account previews mask actual Cookie and access-token values, excluding OAuth refresh material', async () => {
  const { credentialPreview } = await import('../src/auth/service.ts');
  assert.equal(
    credentialPreview(
      '[{"name":"session","value":"session-long-abcdef"}]',
      'browser_cookies_json',
    ),
    'sess****cdef',
  );
  assert.equal(
    credentialPreview('session=session-long-abcdef; short=x', 'cookie_header'),
    'sess****cdef',
  );
  assert.equal(
    credentialPreview(
      '{"access_token":"access-long-abcdef","refresh_token":"never-display-refresh"}',
      'oauth2',
    ),
    'acce****cdef',
  );
  assert.equal(
    credentialPreview('{"refresh_token":"never-display-refresh"}', 'oauth2'),
    '••••••••',
  );
  assert.equal(
    credentialPreview('malformed-cookie-json', 'browser_cookies_json'),
    '••••••••',
  );
});
