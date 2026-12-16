import { test } from 'node:test';
import assert from 'node:assert/strict';
import iconv from 'iconv-lite';
import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { SdkError } from '../src/host/errors.ts';
import { createFileAssetStore } from '../src/host/assets.ts';
import {
  createCollectorCapabilities,
  createCookieJar,
} from '../src/host/index.ts';
import {
  createHttpBroker,
  decodeText,
  isPublicAddress,
  createDohResolver,
} from '../src/host/http.ts';

for (const kind of ['http.request', 'assets.download'] as const)
  test(`${kind} removes a host-injected custom credential header on cross-origin redirects`, async () => {
    const seen: Array<string | undefined> = [];
    const request = createHttpBroker(
      {},
      {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async (url, _address, _signal, _limit, options) => {
          seen.push(options.headers?.['x-account-key']);
          return url.hostname === 'first.example'
            ? {
                status: 302,
                headers: { location: 'https://second.example/file' },
                body: '',
              }
            : { status: 200, headers: {}, body: 'file' };
        },
      },
    );
    const capabilities = createCollectorCapabilities({
      sourceUrl: 'https://first.example/',
      request,
      secrets: async () => 'fixture-secret',
      assets: {
        save: async (input) => ({
          assetId: 'a'.repeat(64),
          sha256: 'a'.repeat(64),
          bytes: input.bytes.length,
          contentType: input.contentType,
          sourceId: null,
          sourceUrl: input.sourceUrl,
          createdAt: new Date().toISOString(),
          storagePath: '',
        }),
        get: async () => undefined,
      },
    });
    const credential = { name: 'account', header: 'x-account-key', prefix: '' };
    await capabilities[kind](
      kind === 'http.request'
        ? [{ url: 'https://first.example/file', credential }]
        : ['https://first.example/file', { credential }],
      new AbortController().signal,
    );
    assert.deepEqual(seen, ['fixture-secret', undefined]);
  });

test('redirect cookies are stored against the response origin, never the final origin', async () => {
  const jar = createCookieJar();
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async (url) =>
        url.hostname === 'first.example'
          ? {
              status: 302,
              headers: { location: 'https://second.example/final' },
              setCookies: ['first=session-a; Path=/; Secure'],
              body: '',
            }
          : {
              status: 200,
              headers: {},
              setCookies: ['second=session-b; Path=/; Secure'],
              body: 'ok',
            },
    },
  );
  const capabilities = createCollectorCapabilities({
    cookieJar: jar,
    request: broker,
  });
  await capabilities['http.request'](
    [{ url: 'https://first.example/start' }],
    new AbortController().signal,
  );
  assert.equal(
    await jar.getCookieString('https://first.example/'),
    'first=session-a',
  );
  assert.equal(
    await jar.getCookieString('https://second.example/'),
    'second=session-b',
  );
  const result = await broker(
    'https://first.example/start',
    {},
    new AbortController().signal,
  );
  assert.deepEqual(result.setCookies, ['second=session-b; Path=/; Secure']);
});

test('a cookie set by a redirect is available to the next allowed hop', async () => {
  const jar = createCookieJar();
  let actual: string | undefined;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async (url, _address, _signal, _limit, options) => {
        if (url.pathname === '/start')
          return {
            status: 302,
            headers: { location: '/finish' },
            setCookies: ['session=from-start; Path=/; Secure'],
            body: '',
          };
        actual = options.headers?.cookie;
        return { status: 200, headers: {}, body: 'ok' };
      },
    },
  );
  const capabilities = createCollectorCapabilities({
    cookieJar: jar,
    request: broker,
  });
  await capabilities['http.request'](
    [{ url: 'https://first.example/start' }],
    new AbortController().signal,
  );
  assert.equal(actual, 'session=from-start');
});

test('automatic cookie headers are recalculated for each redirected path', async () => {
  const jar = createCookieJar();
  await jar.setCookie(
    'private=path-only; Path=/start; Secure',
    'https://first.example/start',
  );
  const headers: Array<string | undefined> = [];
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async (url, _address, _signal, _limit, options) => {
        headers.push(options.headers?.cookie);
        return url.pathname === '/start'
          ? { status: 302, headers: { location: '/finish' }, body: '' }
          : { status: 200, headers: {}, body: 'ok' };
      },
    },
  );
  const capabilities = createCollectorCapabilities({
    cookieJar: jar,
    request: broker,
  });
  await capabilities['http.request'](
    [{ url: 'https://first.example/start' }],
    new AbortController().signal,
  );
  assert.deepEqual(headers, ['private=path-only', undefined]);
});

test('the logical HTTP deadline bounds retry backoff instead of granting a fresh timeout', async () => {
  let calls = 0;
  const broker = createHttpBroker(
    { timeoutMs: 30 },
    {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async () => {
        if (++calls === 1) throw new Error('connection reset');
        return { status: 200, headers: {}, body: 'too late' };
      },
    },
  );
  await assert.rejects(
    broker('https://first.example/', {}, new AbortController().signal),
    /HTTP_TIMEOUT/,
  );
  assert.equal(calls, 1);
});

test('real HTTP redirects retain host-owned cookies without transferring them to another host', async () => {
  const jar = createCookieJar();
  let received: string | undefined;
  let port = 0;
  const server = createServer((req, res) => {
    if (req.headers.host?.startsWith('first.example:')) {
      res.writeHead(302, {
        location: `http://second.example:${port}/finish`,
        'set-cookie': 'first=private-a; Path=/',
      });
      res.end();
    } else {
      received = req.headers.cookie;
      res.writeHead(200, { 'set-cookie': 'second=updated-b; Path=/' });
      res.end('ok');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as import('node:net').AddressInfo).port;
  try {
    await jar.setCookie(
      'second=prior-b; Path=/',
      `http://second.example:${port}`,
    );
    const broker = createHttpBroker(
      {},
      {
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
        privateNetworkAllowlist: async () => ['127.0.0.1/32'],
      },
    );
    const capabilities = createCollectorCapabilities({
      cookieJar: jar,
      request: broker,
    });
    await capabilities['http.request'](
      [{ url: `http://first.example:${port}/start` }],
      new AbortController().signal,
    );
    assert.equal(received, 'second=prior-b');
    assert.equal(
      await jar.getCookieString(`http://first.example:${port}/`),
      'first=private-a',
    );
    assert.equal(
      await jar.getCookieString(`http://second.example:${port}/`),
      'second=updated-b',
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('media streams beyond 64 MiB without buffering and cleans up on limit failure', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ow-http-media-'));
  const chunk = Buffer.alloc(1024 * 1024, 8);
  const size = 65 * chunk.length;
  const scope = await createFileAssetStore(folder);
  const server = createServer(async (incoming, response) => {
    if (incoming.url === '/start') {
      response.writeHead(302, { location: '/video' }).end();
      return;
    }
    assert.equal(incoming.headers['x-session'], 'fixture');
    response.writeHead(200, { 'content-type': 'video/mp4' });
    const client = new AbortController();
    response.once('close', () => client.abort());
    try {
      for (let count = 0; count < 65; count++) {
        if (!response.write(chunk))
          await once(response, 'drain', { signal: client.signal });
      }
      response.end();
    } catch (error) {
      if (!client.signal.aborted) throw error;
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const endpoint = 'http://127.0.0.1:' + address.port;
    const get = createHttpBroker(
      {},
      {
        privateNetworkAllowlist: async () => ['127.0.0.1/32'],
      },
    );
    let result;
    const headersForUrl = async (url: URL, headers: Record<string, string>) =>
      url.pathname === '/video'
        ? { ...headers, 'x-session': 'fixture' }
        : headers;
    const consume =
      (maxBytes: number) =>
      async ({
        url,
        headers,
        body,
      }: Parameters<
        NonNullable<import('../src/host/http.ts').HttpRequestOptions['consume']>
      >[0]) => {
        try {
          result = await scope.saveStream({
            body,
            maxBytes,
            sourceId: 'example',
            sourceUrl: url.href,
            contentType: headers['content-type'],
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'ASSET_TOO_LARGE')
            throw new Error('HTTP_BODY_LIMIT');
          throw error;
        }
      };
    const response = await get(
      endpoint + '/start',
      {
        binary: true,
        maxBytes: size,
        headersForUrl,
        consume: consume(size),
      },
      AbortSignal.timeout(10_000),
    );
    assert.equal(response.body.length, 0);
    assert.ok(result);
    const asset = result as Awaited<ReturnType<typeof scope.saveStream>>;
    assert.equal(asset.bytes, size);
    assert.equal(
      (await stat(join(folder, 'sources', 'example', asset.assetId))).size,
      size,
    );
    await assert.rejects(
      get(
        endpoint + '/start',
        {
          binary: true,
          maxBytes: 2 * chunk.length,
          headersForUrl,
          consume: consume(2 * chunk.length),
        },
        AbortSignal.timeout(10_000),
      ),
      /HTTP_BODY_LIMIT/,
    );
    const capabilities = createCollectorCapabilities({
      sourceUrl: endpoint,
      request: get,
      assets: createFileAssetStore(folder, async () => {
        throw new Error('MEDIA_STORAGE_LOW');
      }),
    });
    await assert.rejects(
      capabilities['assets.download']([
        endpoint + '/video', { headers: { 'x-session': 'fixture' } },
      ], AbortSignal.timeout(10_000)),
      /MEDIA_STORAGE_LOW/,
    );
    assert.equal(
      (await readdir(folder)).some((file) => file.startsWith('.incoming-')),
      false,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(folder, { recursive: true, force: true });
  }
});

const signal = () => new AbortController().signal;
const publicAddress = { address: '93.184.216.34', family: 4 };
const request = (
  broker: ReturnType<typeof createHttpBroker>,
  url: string,
  options = {},
) => broker(url, options, signal());

test('asset downloads ignore media fragments and still enforce broker restrictions', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ow-http-fragment-'));
  const resource = 'https://cdn.example/image%23part.png?size=large%23v2';
  const requests: string[] = [];
  try {
    const broker = createHttpBroker({}, {
      resolve: async (host) => host === 'private.example'
        ? [{ address: '10.1.1.1', family: 4 }]
        : [publicAddress],
      transport: async (url) => {
        requests.push(url.href);
        return url.pathname === '/redirect'
          ? { status: 302, headers: { location: 'https://private.example/image' }, body: '' }
          : { status: 200, headers: { 'content-type': 'image/png' }, body: 'image-fixture' };
      },
    });
    const download = createCollectorCapabilities({
      sourceId: 'test',
      sourceUrl: 'https://publisher.example/article',
      request: broker,
      assets: createFileAssetStore(folder),
    })['assets.download'];
    const withFragment = await download([resource + '#view=2'], signal());
    assert.deepEqual(withFragment, await download([resource], signal()));
    await assert.rejects(download(['https://private.example/image#view'], signal()), /NETWORK_DENIED/);
    await assert.rejects(download(['https://name@cdn.example/image#view'], signal()), /NETWORK_DENIED/);
    await assert.rejects(download(['https://cdn.example/redirect#view'], signal()), /NETWORK_DENIED/);
    assert.deepEqual(requests, [resource, resource, 'https://cdn.example/redirect']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('media-type constraints reject HTML before archiving it or retrying the request', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ow-http-media-type-'));
  let requests = 0;
  const webp = Buffer.from('RIFF\x08\x00\x00\x00WEBPbody');
  const server = createServer((incoming, response) => {
    requests++;
    if (incoming.url === '/binary-webp') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.write(webp.subarray(0, 4));
      setImmediate(() => response.end(webp.subarray(4)));
    } else if (incoming.url === '/binary-html')
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end('<p>placeholder</p>');
    else if (incoming.url === '/image' && incoming.headers.accept === 'image/*')
      response.writeHead(200, { 'content-type': 'image/png' }).end('image');
    else response.writeHead(200, { 'content-type': 'text/html' }).end('<p>placeholder</p>');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const sourceUrl = 'http://127.0.0.1:' + address.port;
    const get = createHttpBroker({}, {
      privateNetworkAllowlist: async () => ['127.0.0.1/32'],
    });
    const store = createFileAssetStore(folder);
    for (const assets of [store, { ...store, saveStream: undefined }]) {
      const download = createCollectorCapabilities({ sourceUrl, sourceId: 'test', request: get, assets })['assets.download'];
      await assert.rejects(download([sourceUrl + '/placeholder', { expectedMediaType: 'image' }], signal()), /ASSET_UNEXPECTED_CONTENT_TYPE/);
      await assert.rejects(download([sourceUrl + '/binary-html', { expectedMediaType: 'image' }], signal()), /ASSET_UNEXPECTED_CONTENT_TYPE/);
    }
    assert.equal(requests, 4);
    assert.deepEqual(await readdir(folder), []);
    for (const assets of [store, { ...store, saveStream: undefined }]) {
      const download = createCollectorCapabilities({ sourceUrl, sourceId: 'test', request: get, assets })['assets.download'];
      const image = await download([sourceUrl + '/binary-webp', { expectedMediaType: 'image' }], signal());
      assert.match(JSON.stringify(image), /image\/webp/);
      assert.equal(image && typeof image === 'object' && !Array.isArray(image) ? image.bytes : null, webp.length);
    }
    assert.equal(requests, 6);
    const download = createCollectorCapabilities({ sourceUrl, sourceId: 'test', request: get, assets: store })['assets.download'];
    const image = await download([sourceUrl + '/image', { expectedMediaType: 'image' }], signal());
    assert.match(JSON.stringify(image), /image\/png/);
    await assert.rejects(download([sourceUrl + '/image', {
      expectedMediaType: 'image', headers: { Accept: 'text/html' },
    }], signal()), /ASSET_UNEXPECTED_CONTENT_TYPE/);
    const other = await download([sourceUrl + '/image'], signal());
    assert.match(JSON.stringify(other), /text\/html/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(folder, { recursive: true, force: true });
  }
});

test('encrypted DNS uses a configured pinned TLS origin and refuses private answers or resolver redirects', async () => {
  const config = {
    url: 'https://dns.alidns.com/resolve',
    bootstrapAddress: '223.5.5.5',
  };
  const resolve = createDohResolver(config, async (url, address) => {
    assert.equal(url.origin, 'https://dns.alidns.com');
    assert.equal(url.searchParams.get('name'), 'www.cls.cn');
    assert.deepEqual(address, { address: '223.5.5.5', family: 4 });
    return {
      status: 200,
      body: JSON.stringify({
        Status: 0,
        Answer: [{ type: 1, data: publicAddress.address }],
      }),
    };
  });
  assert.deepEqual(await resolve('www.cls.cn'), [publicAddress]);
  const malicious = createDohResolver(config, async () => ({
    status: 200,
    body: JSON.stringify({
      Status: 0,
      Answer: [{ type: 1, data: '127.0.0.1' }],
    }),
  }));
  await assert.rejects(malicious('www.cls.cn'), /NETWORK_DENIED/);
  const redirect = createDohResolver(config, async () => ({
    status: 302,
    headers: { location: 'https://other.example' },
    body: '',
  }));
  await assert.rejects(redirect('www.cls.cn'), /DNS_FAILED/);
  assert.throws(
    () =>
      createDohResolver({
        url: 'https://dns.alidns.com/resolve',
        bootstrapAddress: '127.0.0.1',
      }),
    /INVALID_DOH_CONFIG/,
  );
});

test('non-public addresses, including mapped IPv6, are rejected', () => {
  for (const address of [
    '127.0.0.1',
    '0.0.0.0',
    '10.0.0.2',
    '172.16.1.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '192.0.2.1',
    '203.0.113.1',
    '224.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '2001:db8::1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress(publicAddress.address), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('protocols, credentials and IP literals are rejected', async () => {
  let resolved = false;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => {
        resolved = true;
        return [publicAddress];
      },
    },
  );
  for (const url of [
    'ftp://example.com',
    'file:///etc/passwd',
    'https://user:pass@example.com',
    'https://127.0.0.1',
  ]) {
    await assert.rejects(request(broker, url), /NETWORK_DENIED/);
  }
  assert.equal(resolved, false);
});

test('non-default ports are allowed', async () => {
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async (url) => {
        assert.equal(url.port, '8443');
        return { status: 200, body: 'ok' };
      },
    },
  );
  const response = await request(broker, 'https://example.com:8443/feed');
  assert.equal(response.body.toString('utf8'), 'ok');
});

test('all DNS answers must be public before any connection is attempted', async () => {
  let connected = false;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress, { address: '10.1.1.1', family: 4 }],
      transport: async () => {
        connected = true;
        return { status: 200, body: '{}' };
      },
    },
  );
  await assert.rejects(
    request(broker, 'https://example.com'),
    /NETWORK_DENIED/,
  );
  assert.equal(connected, false);
});

test('the checked DNS address is passed to transport and redirects are checked again', async () => {
  let lookups = 0;
  let connections = 0;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () =>
        ++lookups === 1
          ? [publicAddress]
          : [{ address: '127.0.0.1', family: 4 }],
      transport: async (_url, address) => {
        connections++;
        assert.deepEqual(address, publicAddress);
        return {
          status: 302,
          headers: { location: '/redirected' },
          body: '',
        };
      },
    },
  );
  await assert.rejects(
    request(broker, 'https://example.com'),
    /NETWORK_DENIED/,
  );
  assert.equal(lookups, 2);
  assert.equal(connections, 1);
});

test('broker limits redirect chains, response sizes and request headers', async () => {
  const common = { resolve: async () => [publicAddress] };
  const redirects = createHttpBroker(
    { maxRedirects: 1 },
    {
      ...common,
      transport: async () => ({
        status: 302,
        headers: { location: '/' },
        body: '',
      }),
    },
  );
  await assert.rejects(
    request(redirects, 'https://example.com'),
    /REDIRECT_LIMIT/,
  );
  const oversized = createHttpBroker(
    { maxTextBytes: 10 },
    {
      ...common,
      transport: async () => ({
        status: 200,
        body: JSON.stringify('x'.repeat(100)),
      }),
    },
  );
  await assert.rejects(
    request(oversized, 'https://example.com'),
    /HTTP_BODY_LIMIT/,
  );
  const broker = createHttpBroker(
    {},
    {
      ...common,
      transport: async () => ({ status: 200, body: 'ok' }),
    },
  );
  await assert.rejects(
    request(broker, 'https://example.com', {
      headers: { 'x-test': 'ok\r\ninjected: true' },
    }),
    /INVALID_HTTP_HEADER/,
  );
});

test('POST bodies and selected headers reach the transport', async () => {
  let seen: Record<string, unknown> = {};
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async (_url, _address, _signal, _maxBytes, options) => {
        seen = {
          method: options.method,
          headers: options.headers,
          body: options.body?.toString(),
        };
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          setCookies: ['sid=abc; Path=/'],
          body: '{"ok":true}',
        };
      },
    },
  );
  const response = await request(broker, 'https://example.com/api', {
    method: 'POST',
    headers: { 'x-token': 'secret', cookie: 'manual=1' },
    body: '{"hello":"world"}',
  });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.body, '{"hello":"world"}');
  assert.equal((seen.headers as Record<string, string>)['x-token'], 'secret');
  assert.equal((seen.headers as Record<string, string>).cookie, 'manual=1');
  assert.deepEqual(response.setCookies, ['sid=abc; Path=/']);
  assert.equal(response.body.toString('utf8'), '{"ok":true}');
});

test('large OAuth headers reach transport but total bytes and header count stay bounded', async () => {
  const authorization = 'Bearer ' + 'a'.repeat(12 * 1024);
  let calls = 0;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async (_url, _address, _signal, _maxBytes, options) => {
        calls++;
        assert.equal(options.headers?.authorization, authorization);
        return { status: 200, body: 'ok' };
      },
    },
  );
  await request(broker, 'https://example.com/profile', {
    headers: { authorization },
  });
  for (const headers of [
    { authorization: 'Bearer ' + 'a'.repeat(64 * 1024) },
    { 'x-one': 'a'.repeat(33 * 1024), 'x-two': 'b'.repeat(33 * 1024) },
    Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['x-' + i, 'a'])),
  ]) {
    await assert.rejects(
      request(broker, 'https://example.com/profile', { headers }),
      (error: Error) => error.message === 'HTTP_HEADER_LIMIT',
    );
  }
  assert.equal(calls, 1);
});

test('HTTP deadline also covers a hanging DNS resolver', async () => {
  const broker = createHttpBroker(
    { timeoutMs: 30 },
    {
      resolve: async () => new Promise(() => {}),
    },
  );
  // AbortSignal.timeout is unref'ed; keep the test process alive while testing it.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(
      request(broker, 'https://example.com'),
      /HTTP_TIMEOUT/,
    );
  } finally {
    clearTimeout(keepAlive);
  }
});

test('text decoding honors BOM, HTTP charset, HTML meta and explicit encoding', () => {
  assert.equal(
    decodeText(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('你好')])),
    '你好',
  );
  const gbk = iconv.encode('中文站点', 'gbk');
  assert.equal(decodeText(gbk, 'text/html; charset=gbk'), '中文站点');
  const meta = Buffer.concat([
    Buffer.from('<meta charset="gb2312">'),
    iconv.encode('中文内容', 'gbk'),
  ]);
  assert.equal(decodeText(meta), '<meta charset="gb2312">中文内容');
  assert.equal(decodeText(gbk, undefined, 'gbk'), '中文站点');
  assert.throws(
    () => decodeText(Buffer.from('x'), undefined, 'not-a-real-charset'),
    /INVALID_ENCODING/,
  );
});

test('gzip responses are decompressed before the body limit check', async () => {
  const broker = createHttpBroker(
    { maxTextBytes: 1024 },
    {
      resolve: async () => [publicAddress],
      transport: async () => ({
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        },
        body: gzipSync('{"compressed":true}'),
      }),
    },
  );
  const response = await request(broker, 'https://example.com');
  assert.equal(response.body.toString('utf8'), '{"compressed":true}');
  assert.equal(response.headers['content-encoding'], undefined);
});

test('an already-aborted task signal is not sent', async () => {
  let calls = 0;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async () => {
        calls += 1;
        return { status: 200, body: 'ok' };
      },
    },
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    broker('https://example.com', {}, controller.signal),
    /HTTP_ABORTED/,
  );
  assert.equal(calls, 0);
});

test('a transport failure is retried once for GET/HEAD but not for POST', async () => {
  let gets = 0;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async () => {
        gets += 1;
        if (gets === 1) throw new Error('socket hang up');
        return { status: 200, body: '{"ok":true}' };
      },
    },
  );
  const response = await request(broker, 'https://example.com');
  assert.equal(response.body.toString('utf8'), '{"ok":true}');
  assert.equal(gets, 2);

  let posts = 0;
  const posting = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async () => {
        posts += 1;
        throw new Error('socket hang up');
      },
    },
  );
  await assert.rejects(
    posting('https://example.com', { method: 'POST', body: 'x' }, signal()),
    /HTTP_FAILED/,
  );
  assert.equal(posts, 1);
});

test('low-level failures are sanitized', async () => {
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [publicAddress],
      transport: async () => ({ status: 200, body: '{"hello":"world"}' }),
    },
  );
  const response = await request(broker, 'https://example.com');
  assert.equal(response.body.toString('utf8'), '{"hello":"world"}');
  for (const message of ['private path or address', 'PROXY_FIXTURE_PRIVATE', 'ENOENT: fixture-private host path']) {
    const failing = createHttpBroker(
      {},
      {
        resolve: async () => {
          throw new Error(message);
        },
      },
    );
    await assert.rejects(
      failing('https://example.com', { method: 'POST' }, new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof SdkError);
        assert.equal(error.message, 'HTTP_FAILED');
        return true;
      },
    );
  }
});

test('a request can refuse redirects but cannot raise the host redirect ceiling', async () => {
  const visited: string[] = [];
  const request = createHttpBroker(
    { maxRedirects: 1 },
    {
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      transport: async (url) => {
        visited.push(url.pathname);
        return {
          status: 302,
          headers: { location: '/next-' + visited.length },
          body: '',
        };
      },
    },
  );
  await assert.rejects(
    request(
      'https://example.test/start',
      { maxRedirects: 0 },
      new AbortController().signal,
    ),
    /REDIRECT_LIMIT/,
  );
  assert.deepEqual(visited, ['/start']);
  visited.length = 0;
  await assert.rejects(
    request(
      'https://example.test/start',
      { maxRedirects: 10 },
      new AbortController().signal,
    ),
    /REDIRECT_LIMIT/,
  );
  assert.deepEqual(visited, ['/start', '/next-1']);
});
