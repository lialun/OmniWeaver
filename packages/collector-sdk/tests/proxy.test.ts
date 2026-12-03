import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createHttpBroker } from '../src/host/http.ts';
import { parseProxyUrl } from '../src/host/proxy.ts';

test('parseProxyUrl accepts HTTP(S)/SOCKS5 proxies and keeps credentials out of server', () => {
  assert.deepEqual(parseProxyUrl('http://127.0.0.1:7890'), {
    server: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseProxyUrl('socks5://user:p%40ss@localhost:1080'), {
    server: 'socks5://localhost:1080',
    username: 'user',
    password: 'p@ss',
  });
  assert.throws(() => parseProxyUrl('ftp://proxy.example:21'), /PROXY_INVALID/);
  assert.throws(
    () => parseProxyUrl('http://proxy.example:8080/path'),
    /PROXY_INVALID/,
  );
});

test('HTTP broker sends source requests through an authenticated proxy', async () => {
  let seen: {
    url?: string;
    host?: string;
    authorization?: string;
  } = {};
  const proxy = createServer((req, res) => {
    seen = {
      url: req.url,
      host: req.headers.host,
      authorization: req.headers['proxy-authorization'] as string | undefined,
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ via: 'proxy' }));
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const port = (proxy.address() as AddressInfo).port;
  const broker = createHttpBroker(
    {},
    {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      proxy: `http://user:pass@127.0.0.1:${port}`,
    },
  );
  try {
    const response = await broker(
      'http://example.com/data?x=1',
      { method: 'GET' },
      new AbortController().signal,
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.toString('utf8'), '{"via":"proxy"}');
    assert.equal(seen.url, 'http://93.184.216.34/data?x=1');
    assert.equal(seen.host, 'example.com');
    assert.equal(
      seen.authorization,
      `Basic ${Buffer.from('user:pass').toString('base64')}`,
    );

    const fakeIpBroker = createHttpBroker(
      {},
      {
        resolve: async () => [{ address: '198.18.0.10', family: 4 }],
        proxy: `http://127.0.0.1:${port}`,
      },
    );
    await assert.rejects(() => fakeIpBroker('http://blocked.example/data', {method:'GET'}, new AbortController().signal), /NETWORK_DENIED/);
    const directFakeIpBroker = createHttpBroker(
      {},
      { resolve: async () => [{ address: '198.18.0.10', family: 4 }] },
    );
    await assert.rejects(
      directFakeIpBroker(
        'http://blocked.example/data',
        { method: 'GET' },
        new AbortController().signal,
      ),
      /NETWORK_DENIED/,
    );
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
