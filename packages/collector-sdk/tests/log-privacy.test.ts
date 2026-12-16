import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createCollectorCapabilities,
  createCookieJar,
} from '../src/host/index.ts';
import type { JsonValue } from '../src/contracts/index.ts';

test('credential echo logs mask actual values before clipping while response data remains complete', async () => {
  const secret = 'fixture-credential+/=actual-only';
  const messages: string[] = [];
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com/feed',
    secrets: async () => secret,
    request: async (url, options) => {
      assert.equal(options.headers?.authorization, secret);
      return {
        url,
        status: 200,
        headers: {},
        setCookies: [],
        body: Buffer.from(secret),
      };
    },
    log: (message) => messages.push(message),
  });
  const signal = new AbortController().signal;
  const response = (await capabilities['http.request'](
    [
      {
        url: 'https://example.com/echo',
        credential: { name: 'account', prefix: '' },
      },
    ],
    signal,
  )) as { text: string };
  assert.equal(response.text, secret, 'collection response is ordinary data');
  const encoded = encodeURIComponent(secret);
  const form = new URLSearchParams({ v: secret }).toString().slice(2);
  await capabilities.log(
    [
      secret,
      encoded,
      encoded.replace(/%[A-F0-9]{2}/g, (part) => part.toLowerCase()),
      form,
      { echoed: secret },
    ],
    signal,
  );
  await capabilities.log(['x'.repeat(3995) + secret], signal);
  await capabilities.log(
    ['Bearer bonds are debt securities.', { token: 42, secret: false }],
    signal,
  );
  assert.equal(
    messages[0],
    '[redacted] [redacted] [redacted] [redacted] {"echoed":"[redacted]"}',
  );
  assert.equal(messages[1], 'x'.repeat(3995) + '[reda');
  assert.equal(
    messages[2],
    'Bearer bonds are debt securities. {"token":42,"secret":false}',
  );
});

test('credential tracking retains old and rotated values within one execution', async () => {
  const messages: string[] = [];
  let secret = 'first-fixture-only';
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com',
    secrets: async () => secret,
    request: async (url) => ({
      url,
      status: 200,
      headers: {},
      setCookies: [],
      body: Buffer.from('ok'),
    }),
    log: (message) => messages.push(message),
  });
  const signal = new AbortController().signal;
  for (const current of ['first-fixture-only', 'second-fixture-only']) {
    secret = current;
    await capabilities['http.request'](
      [{ url: 'https://example.com', credential: { name: 'account' } }],
      signal,
    );
  }
  await capabilities.log(['first-fixture-only second-fixture-only'], signal);
  assert.deepEqual(messages, ['[redacted] [redacted]']);
});

test('structured log keys and escaped secret strings are protected', async () => {
  const secret = 'fixture-"quoted\\credential';
  const messages: string[] = [];
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com',
    secrets: async () => secret,
    request: async (url) => ({
      url,
      status: 200,
      headers: {},
      setCookies: [],
      body: Buffer.from('ok'),
    }),
    log: (message) => messages.push(message),
  });
  const signal = new AbortController().signal;
  await capabilities['http.request'](
    [{ url: 'https://example.com', credential: { name: 'account' } }],
    signal,
  );
  await capabilities.log([{ [secret]: secret }], signal);
  assert.deepEqual(messages, ['{"[redacted]":"[redacted]"}']);
});

test('host-injected cookie components and fresh response cookies stay out of logs', async () => {
  const jar = createCookieJar();
  await jar.setCookie('sid=fixture-old-cookie; Path=/', 'https://example.com');
  const messages: string[] = [];
  const capabilities = createCollectorCapabilities({
    cookieJar: jar,
    request: async (url, options) => {
      assert.equal(options.headers?.cookie, 'sid=fixture-old-cookie');
      return {
        url,
        status: 200,
        headers: {},
        setCookies: ['sid=fixture-new-cookie; Path=/'],
        body: Buffer.from('ok'),
      };
    },
    log: (message) => messages.push(message),
  });
  const signal = new AbortController().signal;
  await capabilities['http.request']([{ url: 'https://example.com' }], signal);
  await capabilities.log(
    ['fixture-old-cookie fixture-new-cookie sid=fixture-old-cookie'],
    signal,
  );
  assert.deepEqual(messages, ['[redacted] [redacted] [redacted]']);
});

test('an explicit managed cookie bundle protects each actual value without censoring public field names', async () => {
  const messages: string[] = [];
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com',
    secrets: async () => 'sid=fixture-session; auth=fixture-auth',
    request: async (url) => ({
      url,
      status: 200,
      headers: {},
      setCookies: [],
      body: Buffer.from('ok'),
    }),
    log: (message) => messages.push(message),
  });
  const signal = new AbortController().signal;
  await capabilities['http.request'](
    [
      {
        url: 'https://example.com',
        credential: { name: 'browser_cookies', header: 'cookie', prefix: '' },
      },
    ],
    signal,
  );
  await capabilities.log(
    ['fixture-session fixture-auth', { cookie: 'public word' }],
    signal,
  );
  assert.deepEqual(messages, [
    '[redacted] [redacted] {"cookie":"public word"}',
  ]);
});

test('a browser cookie read and configured proxy password are protected by the same log boundary', async () => {
  const messages: string[] = [];
  let readCookies: (() => Promise<unknown>) | undefined;
  // Only the scope callback is relevant here; no real browser or network starts.
  const browser = {
    createScope(options: { cookies?: () => Promise<unknown> }) {
      readCookies = options.cookies;
      return {};
    },
  } as unknown as NonNullable<
    Parameters<typeof createCollectorCapabilities>[0]['browserRuntime']
  >;
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com',
    proxyUrl: 'http://fixture-user:fixture-proxy-password@proxy.example',
    browserRuntime: browser,
    secrets: async () =>
      JSON.stringify([
        {
          name: 'sid',
          value: 'fixture-browser-cookie',
          domain: 'example.com',
          path: '/',
        },
      ]),
    log: (message) => messages.push(message),
  });
  await readCookies!();
  await capabilities.log(
    ['fixture-browser-cookie fixture-proxy-password'],
    new AbortController().signal,
  );
  assert.deepEqual(messages, ['[redacted] [redacted]']);
});

test("independent collectors do not inherit another execution's credential masks", async () => {
  const messages: JsonValue[] = [];
  const capabilities = createCollectorCapabilities({
    log: (message) => messages.push(message),
  });
  await capabilities.log(
    ['first-fixture-only', { token: 'public-label' }],
    new AbortController().signal,
  );
  assert.deepEqual(messages, ['first-fixture-only {"token":"public-label"}']);
});
