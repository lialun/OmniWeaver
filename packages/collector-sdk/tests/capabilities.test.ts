import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import iconv from 'iconv-lite';
import {
  createCollectorCapabilities,
  createCookieJar,
  createFileAssetStore,
  SdkError,
} from '../src/host/index.ts';
import type { HttpRequester } from '../src/host/index.ts';
import type { JsonValue } from '../src/contracts/index.ts';

const signal = () => new AbortController().signal;
const call = (
  capabilities: Record<
    string,
    (args: JsonValue[], signal: AbortSignal) => Promise<JsonValue>
  >,
  name: string,
  args: JsonValue[],
) => capabilities[name](args, signal());

test('credential site boundaries respect public and private suffixes and HTTPS', async () => {
  for (const [sourceUrl, destination, authorized] of [
    ['https://publisher.co.uk/', 'https://unrelated.co.uk/file', false],
    ['https://publisher.github.io/', 'https://unrelated.github.io/file', false],
    ['https://publisher.co.uk/', 'https://co.uk/file', false],
    ['https://publisher.co.uk/', 'https://api.publisher.co.uk/file', true],
    ['https://news.publisher.co.uk/', 'https://api.publisher.co.uk/file', true],
    ['https://publisher.example/', 'http://publisher.example/file', false],
  ] as const) {
    let lookups = 0;
    const capabilities = createCollectorCapabilities({
      sourceUrl,
      secrets: async () => {
        lookups++;
        return 'fixture-only';
      },
      request: async (url) => ({
        url,
        status: 200,
        headers: {},
        setCookies: [],
        body: Buffer.from('ok'),
      }),
    });
    const result = call(capabilities, 'http.request', [
      { url: destination, credential: { name: 'account' } },
    ]);
    if (authorized) await result;
    else await assert.rejects(result, /CREDENTIAL_UNAUTHORIZED_ORIGIN/);
    assert.equal(lookups, authorized ? 1 : 0);
  }
});

test('managed account cookies take precedence over stale source response cookies', async () => {
  const jar = createCookieJar();
  await jar.setCookie('sid=stale-test-only; Path=/', 'https://example.com');
  let actual: string | undefined;
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com/feed',
    cookieJar: jar,
    secrets: async () => 'sid=current-test-only',
    request: async (url, options) => {
      actual = options.headers?.cookie;
      return {
        url,
        status: 200,
        headers: {},
        setCookies: [],
        body: Buffer.from('ok'),
      };
    },
  });
  await call(capabilities, 'http.request', [
    {
      url: 'https://example.com/feed',
      credential: { name: 'cookies', header: 'cookie', prefix: '' },
    },
  ]);
  assert.equal(actual, 'sid=current-test-only');
  await call(capabilities, 'http.request', [
    { url: 'https://example.com/feed' },
  ]);
  assert.equal(actual, 'sid=stale-test-only');
});

test('credential failures preserve safe host codes without exposing error messages', async () => {
  for (const [code, expected] of [
    ['AUTH_REAUTH_REQUIRED', 'AUTH_REAUTH_REQUIRED'],
    ['AUTH_REFRESH_FAILED', 'AUTH_REFRESH_FAILED'],
    ['unknown-private-value', 'SDK_OPERATION_FAILED'],
  ]) {
    const capabilities = createCollectorCapabilities({
      sourceUrl: 'https://example.com/feed',
      secrets: async () => {
        throw Object.assign(new Error('private response and credential'), {
          code,
        });
      },
    });
    await assert.rejects(
      call(capabilities, 'http.request', [
        { url: 'https://example.com/feed', credential: { name: 'account' } },
      ]),
      (error: Error) => error.message === expected,
    );
  }
});

test('browser Cookie injection is optional while explicit HTTP credentials are required', async () => {
  const sourceUrl = 'https://example.com/feed';
  const capabilities = createCollectorCapabilities({
    sourceUrl,
    browserRuntime: {
      createScope({ cookies }) {
        return {
          command: async () => {
            assert.ok(cookies);
            assert.deepEqual(await cookies(), []);
            return { sessionId: 'browser-fixture' };
          },
          close: async () => {},
        };
      },
      close: async () => {},
    },
    secrets: async (name, destination, lookup) => {
      assert.equal(name, 'browser_cookies');
      assert.equal(destination, sourceUrl);
      if (lookup?.optional) return undefined;
      throw new SdkError('SOURCE_AUTH_REQUIRED');
    },
  });

  assert.deepEqual(
    await call(capabilities, 'browser.command', ['open', null, {}]),
    { sessionId: 'browser-fixture' },
  );
  await assert.rejects(
    call(capabilities, 'http.request', [
      { url: sourceUrl, credential: { name: 'browser_cookies' } },
    ]),
    /SOURCE_AUTH_REQUIRED/,
  );
});

test('collector browser capabilities reject auth-only and undeclared commands at the host boundary', async () => {
  const actions: string[] = [];
  const capabilities = createCollectorCapabilities({
    browserRuntime: {
      createScope: () => ({
        command: async (action) => {
          actions.push(action);
          return null;
        },
        close: async () => {},
      }),
      close: async () => {},
    },
  });
  for (const action of [
    'cookies',
    'evaluateWithInput',
    'dialog',
    'tabs',
    'console',
    'goBack',
    'selectOption',
  ]) {
    await assert.rejects(
      call(capabilities, 'browser.command', [action, 'fixture', {}]),
      /INVALID_BROWSER_ARGUMENT/,
    );
  }
  assert.deepEqual(actions, []);
  await call(capabilities, 'browser.command', [
    'evaluate',
    'fixture',
    { expression: '1' },
  ]);
  assert.deepEqual(actions, ['evaluate']);
});

test('http.request supports POST JSON, custom headers, cookies and text decoding', async () => {
  const seen: Array<{ url: string; options: Record<string, unknown> }> = [];
  const request: HttpRequester = async (url, options) => {
    seen.push({ url, options: options as unknown as Record<string, unknown> });
    if (url.endsWith('/login')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        setCookies: ['sid=abc; Path=/'],
        body: Buffer.from('{"ok":true}'),
        url,
      };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=gbk' },
      setCookies: [],
      body: iconv.encode('中文页面', 'gbk'),
      url,
    };
  };
  const capabilities = createCollectorCapabilities({
    request,
    cookieJar: createCookieJar(),
  });

  const login = (await call(capabilities, 'http.request', [
    {
      url: 'https://example.com/login',
      method: 'POST',
      json: { user: 'me' },
      headers: { 'x-token': 'abc' },
    },
  ])) as { status: number; text: string };
  assert.equal(login.status, 200);
  assert.deepEqual(JSON.parse(login.text), { ok: true });
  assert.equal(seen[0].options.method, 'POST');
  assert.equal(seen[0].options.body, '{"user":"me"}');
  assert.equal(
    (seen[0].options.headers as Record<string, string>)['content-type'],
    'application/json',
  );
  assert.equal(
    (seen[0].options.headers as Record<string, string>)['x-token'],
    'abc',
  );

  const page = (await call(capabilities, 'http.request', [
    { url: 'https://example.com/page' },
  ])) as { text: string };
  assert.equal(page.text, '中文页面');
  assert.equal(
    (seen[1].options.headers as Record<string, string>).cookie,
    'sid=abc',
  );

  const raw = (await call(capabilities, 'http.request', [
    {
      url: 'https://example.com/page',
      method: 'POST',
      form: { a: '1', b: '2' },
    },
  ])) as { status: number; text: string };
  assert.equal(raw.status, 200);
  assert.equal(raw.text, '中文页面');
  assert.equal(seen[2].options.body, 'a=1&b=2');
});

test('html.query extracts rows, attributes and absolute links', async () => {
  const capabilities = createCollectorCapabilities({
    request: async () => {
      throw new Error('no network expected');
    },
  });
  const html = `<ul>
    <li class="row"><a class="title" href="/a">First</a><time>2026-01-01</time></li>
    <li class="row"><a class="title" href="/b">Second</a><time>2026-01-02</time></li>
  </ul>`;
  const rows = await call(capabilities, 'html.query', [
    html,
    {
      selector: '.row',
      baseUrl: 'https://example.com/list',
      fields: {
        title: '.title',
        url: { selector: '.title', attr: 'href' },
        date: { selector: 'time', text: true },
      },
    },
  ]);
  assert.deepEqual(rows, [
    {
      title: 'First',
      url: 'https://example.com/a',
      date: '2026-01-01',
    },
    {
      title: 'Second',
      url: 'https://example.com/b',
      date: '2026-01-02',
    },
  ]);
});

test('sleep is bounded and validates its argument', async () => {
  const capabilities = createCollectorCapabilities({
    request: async () => {
      throw new Error('no network expected');
    },
  });
  await call(capabilities, 'sleep', [1]);
  await assert.rejects(
    call(capabilities, 'sleep', [10_001]),
    /INVALID_SLEEP_ARGUMENT/,
  );
  await assert.rejects(
    call(capabilities, 'sleep', [-1]),
    /INVALID_SLEEP_ARGUMENT/,
  );
});

test('asset download stores binary content and returns only asset metadata', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omniweaver-assets-'));
  const store = createFileAssetStore(directory);
  try {
    const request: HttpRequester = async (url) => ({
      status: 200,
      headers: { 'content-type': 'video/mp4' },
      setCookies: [],
      body: Buffer.from([0, 1, 2, 3, 4]),
      url,
    });
    const capabilities = createCollectorCapabilities({
      request,
      assets: store,
    });
    const asset = await call(capabilities, 'assets.download', [
      'https://cdn.example.com/video.mp4',
      { headers: { referer: 'https://example.com' } },
    ]);
    const info = asset as unknown as {
      assetId: string;
      contentType: string;
      bytes: number;
    };
    assert.match(info.assetId, /^[a-f0-9]{64}$/);
    assert.equal(info.contentType, 'video/mp4');
    assert.equal(info.bytes, 5);
    await stat(join(directory, info.assetId));
    const stored = await store.get(info.assetId);
    assert.equal(stored?.body.length, 5);
    assert.equal(stored?.asset.sourceUrl, 'https://cdn.example.com/video.mp4');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('inline and generated assets retain exact bytes, source scope and metadata without network access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omniweaver-inline-assets-'));
  try {
    const store = createFileAssetStore(directory);
    const caps = createCollectorCapabilities({
      sourceId: 'fixture-source', sourceUrl: 'https://example.com/channel', assets: store,
      request: async () => { throw Error('inline storage must not request a URL'); },
    });
    for (const [text, type] of [['<svg xmlns="http://www.w3.org/2000/svg"><text>图</text></svg>', 'image/svg+xml'], ['%PDF-1.7\nfixture', 'application/pdf']] as const) {
      const bytes = Buffer.from(text);
      const info = await call(caps, 'assets.put', [{ base64: bytes.toString('base64'), contentType: type }]) as unknown as { assetId: string; bytes: number; contentType: string };
      const saved = await store.get(info.assetId);
      assert.deepEqual(saved?.body, bytes);
      assert.equal(saved?.asset.sourceId, 'fixture-source');
      assert.equal(saved?.asset.sourceUrl, 'https://example.com/channel');
      assert.equal(info.bytes, bytes.length);
      assert.equal(info.contentType, type);
      assert.deepEqual(Object.keys(info).sort(), ['assetId','bytes','contentType','sha256']);
    }
    const maximum = await call(caps, 'assets.put', [{ base64: Buffer.alloc(1024 * 1024).toString('base64'), contentType: 'application/octet-stream' }]) as { bytes: number };
    assert.equal(maximum.bytes, 1024 * 1024);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('asset byte writes reject malformed, oversized and scope-changing input and share the download quota', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omniweaver-inline-limits-'));
  try {
    const store = createFileAssetStore(directory);
    const caps = createCollectorCapabilities({
      assets: store, maxAssetTotalBytes: 6,
      request: async url => ({ url, status: 200, headers: {}, setCookies: [], body: Buffer.from('abc') }),
    });
    const valid = { base64: Buffer.from('abc').toString('base64'), contentType: 'application/octet-stream' };
    for (const invalid of [
      { ...valid, base64: '!!!!' }, { ...valid, base64: 'YQ=\n' },
      { ...valid, base64: 'YR==' }, { ...valid, contentType: 'image/png\r\nx: y' },
      { ...valid, sourceId: 'another-source' }, { ...valid, storagePath: '/tmp/escape' },
      { ...valid, base64: Buffer.alloc(1024 * 1024 + 1).toString('base64') },
    ]) await assert.rejects(call(caps, 'assets.put', [invalid]), /INVALID_ASSET_ARGUMENT/);
    await call(caps, 'assets.download', ['https://files.example/test.bin']);
    await call(caps, 'assets.put', [valid]);
    await assert.rejects(call(caps, 'assets.put', [valid]), /ASSET_QUOTA_EXCEEDED/);
    const aborted = new AbortController(); aborted.abort(new Error('fixture-cancelled'));
    await assert.rejects(caps['assets.put']([valid], aborted.signal), /SDK_OPERATION_FAILED/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('concurrent byte writes reserve quota and release it after a failed store write', async () => {
  let fail = true;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const caps = createCollectorCapabilities({
    maxAssetTotalBytes: 3,
    assets: {
      get: async () => undefined,
      save: async ({ bytes }) => {
        if (fail) { await waiting; throw Error('fixture-store-failure'); }
        return { assetId:'a'.repeat(64),sha256:'a'.repeat(64),bytes:bytes.length,contentType:'application/octet-stream',sourceId:null,sourceUrl:'',createdAt:'',storagePath:'' };
      },
    },
  });
  const input = [{base64:'YWJj',contentType:'application/octet-stream'}];
  const first = assert.rejects(call(caps, 'assets.put', input), /SDK_OPERATION_FAILED/);
  await assert.rejects(call(caps, 'assets.put', input), /ASSET_QUOTA_EXCEEDED/);
  release(); await first; fail = false;
  await call(caps, 'assets.put', input);
});

for (const second of ['assets.download', 'assets.put'] as const)
  test(`buffered asset downloads reserve shared quota before a concurrent ${second}`, async () => {
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const caps = createCollectorCapabilities({
      maxAssetTotalBytes: 3,
      request: async (url) => ({
        url,
        status: 200,
        headers: {},
        setCookies: [],
        body: Buffer.from('abc'),
      }),
      assets: {
        get: async () => undefined,
        save: async ({ bytes }) => {
          entered();
          await gate;
          return {
            assetId: 'a'.repeat(64),
            sha256: 'a'.repeat(64),
            bytes: bytes.length,
            contentType: 'application/octet-stream',
            sourceId: null,
            sourceUrl: '',
            createdAt: '',
            storagePath: '',
          };
        },
      },
    });
    const first = call(caps, 'assets.download', ['https://files.example/one']);
    try {
      await ready;
      const other = call(
        caps,
        second,
        second === 'assets.put'
          ? [{ base64: 'YWJj', contentType: 'application/octet-stream' }]
          : ['https://files.example/two'],
      );
      const settled = Promise.allSettled([first, other]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      const results = await settled;
      assert.equal(results[0].status, 'fulfilled');
      assert.equal(results[1].status, 'rejected');
      if (results[1].status === 'rejected')
        assert.match(results[1].reason.message, /ASSET_QUOTA_EXCEEDED/);
    } finally {
      release();
      await first.catch(() => {});
    }
  });

test('authenticated assets use host credentials, reject unauthorized destinations and retain quotas', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omniweaver-private-assets-'));
  const store = createFileAssetStore(directory);
  const destinations: string[] = [];
  let requests = 0;
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com/messages',
    assets: store,
    maxAssetTotalBytes: 5,
    secrets: async (name, url) => {
      assert.equal(name, 'account');
      destinations.push(url!);
      return 'private-access-token';
    },
    request: async (url, options) => {
      requests++;
      assert.equal(
        options.headers?.authorization,
        'Bearer private-access-token',
      );
      assert.equal(options.binary, true);
      assert.equal(options.maxBytes, requests === 1 ? 5 : 2);
      return {
        status: 200,
        headers: { 'content-type': 'image/png' },
        setCookies: [],
        body: Buffer.from([1, 2, 3]),
        url,
      };
    },
  });
  try {
    const options = { credential: { name: 'account' }, maxBytes: 5 };
    const url = 'https://example.com/messages/resources/image';
    const result = await call(capabilities, 'assets.download', [url, options]);
    assert.doesNotMatch(JSON.stringify(result), /private-access-token/);
    assert.deepEqual(destinations, [url]);
    await assert.rejects(
      call(capabilities, 'assets.download', [
        'https://unrelated.test/image',
        options,
      ]),
      /CREDENTIAL_UNAUTHORIZED_ORIGIN/,
    );
    await assert.rejects(
      call(capabilities, 'assets.download', [
        url,
        { ...options, headers: { Authorization: 'override' } },
      ]),
      /INVALID_CREDENTIAL_ARGUMENT/,
    );
    assert.equal(requests, 1);
    await assert.rejects(
      call(capabilities, 'assets.download', [url, options]),
      /ASSET_QUOTA_EXCEEDED/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('managed downloads stream beyond 64 MiB and enforce the aggregate quota', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omniweaver-stream-'));
  const store = createFileAssetStore(directory);
  const chunk = Buffer.alloc(1024 * 1024, 7);
  const request: HttpRequester = async (url, options) => {
    assert.equal(options.maxBytes, 1024 * 1024 * 1024);
    assert.ok(options.consume);
    const { Readable } = await import('node:stream');
    await options.consume({
      url: new URL(url),
      headers: { 'content-type': 'application/octet-stream' },
      body: Readable.from(
        (async function* () {
          for (let i = 0; i < 65; i++) yield chunk;
        })(),
      ),
    });
    return {
      url,
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
      setCookies: [],
      body: Buffer.alloc(0),
    };
  };
  try {
    const caps = createCollectorCapabilities({ request, assets: store });
    const result = (await call(caps, 'assets.download', [
      'https://files.example.test/large.bin',
    ])) as unknown as { bytes: number; assetId: string };
    assert.equal(result.bytes, 65 * 1024 * 1024);
    assert.equal((await store.metadata(result.assetId))?.bytes, result.bytes);
    const limited = createCollectorCapabilities({
      assets: store,
      maxAssetTotalBytes: 1024,
      request: async (url, options) => {
        const { Readable } = await import('node:stream');
        await options.consume!({
          url: new URL(url),
          headers: {},
          body: Readable.from([Buffer.alloc(1025)]),
        });
        throw Error('quota must abort');
      },
    });
    await assert.rejects(
      call(limited, 'assets.download', ['https://files.example.test/over.bin']),
      /ASSET_QUOTA_EXCEEDED/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Cookie header injection requests a scoped host representation without exposing its value', async () => {
  const url = 'https://example.com/articles/current';
  const capabilities = createCollectorCapabilities({
    sourceUrl: 'https://example.com/articles',
    secrets: async (name, destination, options) => {
      assert.equal(name, 'saved-session');
      assert.equal(destination, url);
      assert.deepEqual(options, { optional: false, format: 'cookie_header' });
      return 'sid=fixture-session';
    },
    request: async (destination, options) => {
      assert.equal(destination, url);
      assert.equal(options.headers?.cookie, 'sid=fixture-session');
      assert.equal(options.maxRedirects, 0);
      return {
        status: 200,
        url,
        headers: { 'content-type': 'text/plain' },
        setCookies: [],
        body: Buffer.from('article'),
      };
    },
  });
  const result = await call(capabilities, 'http.request', [
    {
      url,
      credential: { name: 'saved-session', header: 'cookie', prefix: '' },
      maxRedirects: 0,
    },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-session/);
});
