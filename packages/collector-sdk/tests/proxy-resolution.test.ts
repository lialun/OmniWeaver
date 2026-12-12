import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHttpBroker,
  createProxyResolver,
  createTcpConnector,
  createBrowserRuntime,
  parseProxyUrl,
} from '../src/host/index.ts';

const upstream = {
  url: 'https://resolver.example/resolve',
  bootstrapAddress: '93.184.216.34',
};
const proxy = 'http://127.0.0.1:7878';
function answer(...ips: string[]) {
  return {
    status: 200,
    body: JSON.stringify({
      Status: 0,
      Answer: ips.map((data) => ({ type: 1, TTL: 30, data })),
    }),
  };
}

test('proxy lookups use the selected tunnel, never pass site secrets, and recheck redirects', async () => {
  const queries: string[] = [];
  const resolve = createProxyResolver(
    [upstream],
    async (url, addr, _, max, options) => {
      assert.equal(addr.address, upstream.bootstrapAddress);
      assert.equal(url.origin, 'https://resolver.example');
      assert.equal(max, 16384);
      assert.equal(options.method, 'GET');
      assert.deepEqual(options.headers, { accept: 'application/dns-json' });
      assert.ok(options.agent);
      const name = url.searchParams.get('name')!;
      queries.push(name);
      return name === 'private.example'
        ? answer('10.0.0.1')
        : answer('93.184.216.35');
    },
  );
  let count = 0;
  const request = createHttpBroker(
    {},
    {
      proxy,
      resolve,
      transport: async (url, address, _, __, options) => {
        count++;
        assert.equal(address.address, '93.184.216.35');
        assert.equal(url.hostname, 'public.example');
        assert.equal(options.headers?.authorization, 'fixture');
        return {
          status: 302,
          headers: { location: 'https://private.example/' },
          body: '',
        };
      },
    },
  );
  await assert.rejects(
    request(
      'https://public.example/path?q=sensitive',
      { headers: { authorization: 'fixture' } },
      AbortSignal.timeout(3000),
    ),
    /NETWORK_DENIED/,
  );
  assert.equal(count, 1);
  assert.deepEqual(queries, ['public.example', 'private.example']);
});

test('DNS failures never fall back to direct; only retry transport failure through the proxy', async () => {
  let calls = 0;
  const resolve = createProxyResolver(
    [upstream, upstream],
    async (_url, _address, _signal, _limit, options) => {
      assert.ok(options.agent);
      if (++calls === 1) throw new Error('provider unavailable');
      if (calls === 2) return answer('93.184.216.35');
      return answer('93.184.216.35', '198.18.0.1');
    },
  );
  await Promise.all([
    resolve('example.org', proxy),
    resolve('example.org', proxy),
  ]);
  assert.equal(calls, 2);
  await assert.rejects(
    resolve('example.org', 'socks5://127.0.0.1:7891'),
    /NETWORK_DENIED/,
  );
  assert.equal(calls, 3);
  await assert.rejects(
    resolve('example.org', 'socks5://127.0.0.1:7891'),
    /NETWORK_DENIED/,
  );
  assert.equal(calls, 4);
  for (const name of [
    'localhost',
    'pgvector',
    'host.docker.internal',
    'a.local',
    'example.lan',
  ])
    await assert.rejects(resolve(name, proxy), /NETWORK_DENIED/);
  assert.ok((await resolve('localhost')).length);
  assert.equal(calls, 4);
});

test('proxy TCP and browser preflight use remote answers and refuse blocked targets without opening tabs', async () => {
  const seen: string[] = [];
  const resolve = createProxyResolver(
    [upstream],
    async (url, _addr, _signal, _limit, options) => {
      assert.ok(options.agent);
      seen.push(url.searchParams.get('name')!);
      return answer('169.254.169.254');
    },
  );
  const connect = createTcpConnector({ resolve, proxy: async () => proxy });
  await assert.rejects(
    connect('socket.example', 443, AbortSignal.timeout(2000)),
    /NETWORK_DENIED/,
  );
  const browser = createBrowserRuntime({ resolve });
  const scope = browser.createScope({ proxy: parseProxyUrl(proxy) });
  try {
    await assert.rejects(
      scope.command(
        'open',
        null,
        { url: 'https://browser.example/' },
        AbortSignal.timeout(2000),
      ),
      /NETWORK_DENIED/,
    );
  } finally {
    await scope.close();
    await browser.close();
  }
  assert.deepEqual(seen, ['socket.example', 'browser.example']);
});

test('expired and zero TTL answers cannot authorize the next redirect', async () => {
  let calls = 0,
    sent = 0;
  const resolve = createProxyResolver([upstream], async () => {
    if (++calls > 1) return answer('127.0.0.1');
    return {
      status: 200,
      body: JSON.stringify({
        Status: 0,
        Answer: [{ type: 1, TTL: 0, data: '93.184.216.34' }],
      }),
    };
  });
  const req = createHttpBroker(
    {},
    {
      proxy,
      resolve,
      transport: async () => {
        sent++;
        return { status: 302, headers: { location: '/next' }, body: '' };
      },
    },
  );
  await assert.rejects(
    req('https://public.example/', {}, AbortSignal.timeout(2000)),
    /NETWORK_DENIED/,
  );
  assert.equal(calls, 2);
  assert.equal(sent, 1);
});

test('failed proxied DNS cannot leak into a successful local lookup or another session', async () => {
  let sent = false,
    calls = 0;
  const resolve = createProxyResolver([upstream], async () => {
    calls++;
    throw new Error('fixture');
  });
  const request = createHttpBroker(
    {},
    {
      proxy,
      resolve,
      transport: async () => {
        sent = true;
        return { status: 200, body: '' };
      },
    },
  );
  await assert.rejects(
    request(
      'https://public.example/',
      { method: 'POST' },
      AbortSignal.timeout(3000),
    ),
    /HTTP_FAILED/,
  );
  assert.equal(sent, false);
  assert.equal(calls, 1);
});

test('a real proxy receives CONNECT for the pinned resolver address, not the site name', async () => {
  const { createServer } = await import('node:http');
  const server = createServer();
  const connections: string[] = [];
  server.on('connect', (req, socket) => {
    connections.push(req.url!);
    socket.end(
      'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
    );
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const origin = server.address();
    assert.ok(origin && typeof origin !== 'string');
    const resolve = createProxyResolver([upstream]);
    const target = 'http://127.0.0.1:' + origin.port;
    await assert.rejects(resolve('untrusted.example', target), /DNS_FAILED/);
    assert.deepEqual(connections, [upstream.bootstrapAddress + ':443']);
  } finally {
    server.close();
  }
});
