import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  parseNetworkAllowlist,
  matchesNetworkAllowlist,
  createHttpBroker,
  createTcpConnector,
} from '../src/host/index.ts';
test('native proxy transport failures stay distinct from refused authorization', async () => {
  let status = 403;
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    assert.equal(request.url, '93.184.216.34:443');
    socket.end(`HTTP/1.1 ${status} Fixture\r\nConnection: close\r\n\r\n`);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const port = (proxy.address() as import('node:net').AddressInfo).port;
  const connector = createTcpConnector({
    proxy: async () => `http://127.0.0.1:${port}`,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  try {
    for (const code of [403, 407, 408, 429, 500, 502, 503, 504]) {
      status = code;
      await assert.rejects(
        connector('public.example', 443, new AbortController().signal),
        {
          message: [403, 407].includes(code)
            ? 'NETWORK_DENIED'
            : 'NETWORK_FAILED',
        },
      );
    }
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
test('internal policy supports exact IPs, trailing IPv4 wildcards and IPv6 CIDR, with empty deny default', () => {
  const rules = parseNetworkAllowlist([
    '192.168.*.*',
    '10.1.2.3',
    'fd12::/32',
    '::1',
  ]);
  for (const ip of ['192.168.3.5', '10.1.2.3', 'fd12::99', '::1'])
    assert.equal(matchesNetworkAllowlist(ip, rules), true);
  for (const ip of [
    '10.1.2.4',
    '172.16.0.1',
    '169.254.169.254',
    '100.100.100.200',
    'fd00:ec2::254',
  ])
    assert.equal(matchesNetworkAllowlist(ip, rules), false);
  assert.equal(matchesNetworkAllowlist('127.0.0.1', []), false);
  assert.equal(
    matchesNetworkAllowlist(
      '169.254.169.254',
      parseNetworkAllowlist(['0.0.0.0/0']),
    ),
    false,
  );
  for (const rule of [
    '192.*.1.*',
    '999.0.0.1',
    'foo',
    '10.0.0.0/33',
    'https://localhost',
    '*.*.*.*',
  ])
    assert.throws(
      () => parseNetworkAllowlist([rule]),
      /INVALID_NETWORK_ALLOWLIST/,
    );
});
test(
  'native CONNECT can be cancelled while a proxy has not answered',
  { timeout: 10000 },
  async () => {
    const proxy = createServer();
    const peers = new Set<import('node:stream').Duplex>();
    proxy.on('connect', (_request, socket) => {
      peers.add(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as import('node:net').AddressInfo).port;
    const abort = new AbortController();
    try {
      const connector = createTcpConnector({
        proxy: async () => `http://127.0.0.1:${port}`,
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      const accepted = once(proxy, 'connect');
      const pending = connector('public.example', 443, abort.signal);
      const rejected = assert.rejects(() => pending, /abort/i);
      await accepted;
      abort.abort();
      await rejected;
    } finally {
      abort.abort();
      for (const socket of peers) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  },
);
test('HTTP checks current allowlist for literal addresses and each redirect', async () => {
  let rules: string[] = [];
  let calls = 0;
  const request = createHttpBroker(
    {},
    {
      privateNetworkAllowlist: async () => rules,
      resolve: async () => [{ address: '10.0.0.2', family: 4 }],
      transport: async () => {
        calls++;
        return { status: 200, body: 'ok' };
      },
    },
  );
  await assert.rejects(
    () => request('http://10.0.0.2', {}, new AbortController().signal),
    /NETWORK_DENIED/,
  );
  rules = parseNetworkAllowlist(['10.0.0.*']);
  assert.equal(
    (
      await request('http://10.0.0.2', {}, new AbortController().signal)
    ).body.toString(),
    'ok',
  );
  assert.equal(
    (
      await request('http://internal.example', {}, new AbortController().signal)
    ).body.toString(),
    'ok',
  );
  rules = [];
  await assert.rejects(
    () => request('http://internal.example', {}, new AbortController().signal),
    /NETWORK_DENIED/,
  );
  assert.equal(calls, 2);
  const redirects = createHttpBroker(
    {},
    {
      privateNetworkAllowlist: async () => parseNetworkAllowlist(['10.0.0.*']),
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async () => ({
        status: 302,
        headers: { location: 'http://169.254.169.254/' },
        body: '',
      }),
    },
  );
  await assert.rejects(
    () => redirects('https://example.com', {}, new AbortController().signal),
    /NETWORK_DENIED/,
  );
});
test('native socket connector rejects private DNS and mixed public/private DNS before opening a socket', async () => {
  for (const addresses of [
    [{ address: '127.0.0.1', family: 4 }],
    [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ],
  ]) {
    const connect = createTcpConnector({ resolve: async () => addresses });
    await assert.rejects(
      () => connect('example.com', 443, new AbortController().signal),
      /NETWORK_DENIED/,
    );
  }
});
test(
  'native proxy CONNECT pins the validated IP and closes its tunnel on cancellation',
  { timeout: 10000 },
  async () => {
    const proxy = createServer();
    const abort = new AbortController();
    let destination = '';
    const peers = new Set<import('node:stream').Duplex>();
    proxy.on('connect', (request, socket) => {
      peers.add(socket);
      socket.once('close', () => peers.delete(socket));
      destination = request.url ?? '';
      socket.on('error', () => {});
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as import('node:net').AddressInfo).port;
    try {
      const connector = createTcpConnector({
        proxy: async () => `http://127.0.0.1:${port}`,
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      const socket = await connector('public.example', 443, abort.signal);
      const reply = new Promise<string>((resolve, reject) => {
        socket.once('data', (chunk) => resolve(chunk.toString()));
        socket.once('error', reject);
      });
      socket.write('opaque TLS fixture');
      assert.equal(await reply, 'opaque TLS fixture');
      assert.equal(
        destination,
        '93.184.216.34:443',
        'proxy must not resolve the original hostname again',
      );
      const closed = new Promise<void>((resolve) =>
        socket.once('close', () => resolve()),
      );
      abort.abort();
      await closed;
    } finally {
      abort.abort();
      for (const socket of peers) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  },
);

test('HTTP and browser CONNECT pin the same public address even when IPv6 is first', async () => {
  const proxy = createServer();
  const seen: string[] = [];
  proxy.on('request', (req, res) => {
    seen.push(new URL(req.url!).hostname);
    res.end('fixture');
  });
  proxy.on('connect', (req, socket) => {
    seen.push(new URL('https://' + req.url).hostname);
    socket.end('HTTP/1.1 403 Denied\r\n\r\n');
  });
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
  const endpoint =
    'http://127.0.0.1:' +
    (proxy.address() as import('node:net').AddressInfo).port;
  const resolve = async () => [
    { address: '2606:4700:4700::1111', family: 6 },
    { address: '93.184.216.34', family: 4 },
  ];
  const signal = AbortSignal.timeout(5000);
  try {
    const request = createHttpBroker({}, { resolve, proxy: endpoint });
    await request('http://example.invalid/', {}, signal);
    const connect = createTcpConnector({
      resolve,
      proxy: async () => endpoint,
    });
    await assert.rejects(
      connect('example.invalid', 443, signal),
      /NETWORK_DENIED/,
    );
    assert.deepEqual(seen, ['93.184.216.34', '93.184.216.34']);
  } finally {
    proxy.close();
  }
});

test('proxy destinations fail closed on invalid or mixed resolver replies before sending', async () => {
  const publicIp = { address: '93.184.216.34', family: 4 };
  for (const answers of [
    [],
    [{ ...publicIp, family: 6 }],
    [publicIp, { address: '198.18.0.2', family: 4 }],
    [publicIp, { address: '::ffff:127.0.0.1', family: 6 }],
    [publicIp, { address: '169.254.169.254', family: 4 }],
    [publicIp, { address: 'not-an-ip.invalid', family: 4 }],
  ]) {
    let sent = false;
    const resolve = async () => answers;
    const req = createHttpBroker(
      {},
      {
        resolve,
        proxy: 'http://127.0.0.1:8080',
        transport: async () => {
          sent = true;
          return { status: 200, body: 'unexpected' };
        },
      },
    );
    const signal = AbortSignal.timeout(3000);
    await assert.rejects(
      req('https://test.invalid', {}, signal),
      /NETWORK_DENIED/,
    );
    const connect = createTcpConnector({
      resolve,
      proxy: async () => 'http://127.0.0.1:1',
    });
    await assert.rejects(
      connect('test.invalid', 443, signal),
      /NETWORK_DENIED/,
    );
    assert.equal(sent, false);
  }
});
