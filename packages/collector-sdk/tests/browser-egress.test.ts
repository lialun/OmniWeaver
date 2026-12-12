import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { connect } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { createBrowserRuntime } from '../src/host/browser.ts';
import { createBrowserEgress } from '../src/host/browser-egress.ts';

const signal = () => new AbortController().signal;
const close = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));
async function listen(server: Server, host: string, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return (server.address() as AddressInfo).port;
}

for (const encrypted of [false, true])
  test(`browser sockets pin DNS and preserve authority for ${encrypted ? 'HTTPS/WSS' : 'HTTP/WS'}`, async (t) => {
    const names: string[] = [];
    let tls:
      | {
          key: Buffer;
          cert: Buffer;
          SNICallback: (
            name: string,
            callback: (
              error: Error | null,
              context: ReturnType<typeof createSecureContext>,
            ) => void,
          ) => void;
        }
      | undefined;
    if (encrypted) {
      const directory = await mkdtemp(join(tmpdir(), 'ow-egress-tls-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      try {
        await promisify(execFile)('openssl', [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          join(directory, 'key'),
          '-out',
          join(directory, 'cert'),
          '-subj',
          '/CN=rebind.example',
          '-days',
          '1',
        ]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          t.skip('OpenSSL is required to generate the disposable TLS fixture');
          return;
        }
        throw Error('TLS_FIXTURE_PREPARATION_FAILED');
      }
      const key = await readFile(join(directory, 'key'));
      const cert = await readFile(join(directory, 'cert'));
      const context = createSecureContext({ key, cert });
      tls = {
        key,
        cert,
        SNICallback: (name, callback) => {
          names.push(name);
          callback(null, context);
        },
      };
    }
    const serverFor = (handler: RequestListener) =>
      tls ? createTlsServer(tls, handler) : createServer(handler);
    let privateRequests = 0;
    const privateServer = serverFor((_request, response) => {
      privateRequests++;
      response.end('private');
    });
    privateServer.on('upgrade', (_request, socket) => {
      privateRequests++;
      socket.destroy();
    });
    const port = await listen(privateServer, '127.0.0.1');
    t.after(() => close(privateServer));
    let publicRequests = 0;
    const authorities: string[] = [];
    const checkedServer = serverFor((request, response) => {
      publicRequests++;
      authorities.push(request.headers.host!);
      assert.equal(request.headers['proxy-authorization'], undefined);
      response.end('<title>Checked destination</title>');
    });
    checkedServer.on('upgrade', (request, socket) => {
      publicRequests++;
      authorities.push(request.headers.host!);
      assert.equal(request.headers['proxy-authorization'], undefined);
      const accept = createHash('sha1')
        .update(
          String(request.headers['sec-websocket-key']) +
            '258EAFA5-E914-47DA-95CA-C5AB0DC85B11',
        )
        .digest('base64');
      socket.end(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    try {
      await listen(checkedServer, '::1', port);
    } catch (error) {
      if (
        ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      ) {
        t.skip('IPv6 loopback is unavailable');
        return;
      }
      throw error;
    }
    t.after(() => close(checkedServer));
    const probe = createServer();
    const cdpPort = await listen(probe, '127.0.0.1');
    await close(probe);
    // This self-signed fixture tests the tunnel and SNI, not certificate trust.
    const browser = await chromium.launch({
      headless: true,
      args: [
        `--remote-debugging-port=${cdpPort}`,
        '--host-resolver-rules=MAP rebind.example 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-quic',
        '--enable-automation',
        ...(encrypted ? ['--ignore-certificate-errors'] : []),
      ],
    });
    const runtime = createBrowserRuntime({
      cdpUrl: `http://127.0.0.1:${cdpPort}`,
      resolve: async () => [{ address: '::1', family: 6 }],
      privateNetworkAllowlist: async () => ['::1/128'],
    });
    const scope = runtime.createScope({});
    try {
      const url = `${encrypted ? 'https' : 'http'}://rebind.example:${port}/`;
      // The unprotected control must use Chromium's DNS answer directly.
      // An ambient system proxy would resolve the fixture name elsewhere.
      const control = await browser.newContext({
        proxy: { server: 'http://127.0.0.1:9', bypass: '*' },
      });
      try {
        const page = await control.newPage();
        await page.goto(url);
        assert.equal(await page.textContent('body'), 'private');
      } finally {
        await control.close();
      }
      assert.ok(
        privateRequests > 0,
        'the unprotected browser must demonstrate its different DNS answer',
      );
      privateRequests = 0;
      names.length = 0;
      const { sessionId } = (await scope.command(
        'open',
        null,
        { url },
        signal(),
      )) as { sessionId: string };
      assert.deepEqual(
        await scope.command(
          'evaluate',
          sessionId,
          { expression: '({title:document.title,url:location.href})' },
          signal(),
        ),
        { title: 'Checked destination', url },
      );
      assert.equal(
        await scope.command(
          'evaluate',
          sessionId,
          {
            expression: `new Promise(resolve => { const socket = new WebSocket('${encrypted ? 'wss' : 'ws'}://rebind.example:${port}/socket'); socket.onopen = () => { resolve('open'); socket.close(); }; socket.onerror = () => resolve('error'); setTimeout(() => { socket.close(); resolve('timeout'); }, 5000); })`,
          },
          signal(),
        ),
        'open',
      );
      assert.equal(privateRequests, 0);
      assert.ok(publicRequests >= 2);
      assert.ok(authorities.every((host) => host === `rebind.example:${port}`));
      if (encrypted) {
        assert.ok(names.length > 0);
        assert.ok(names.every((name) => name === 'rebind.example'));
      }
    } finally {
      await scope.close();
      await runtime.close();
      await browser.close();
    }
  });

test('browser egress authenticates scopes, revokes closed scopes and leaves independent scopes usable', async () => {
  let requests = 0;
  const target = createServer((request, response) => {
    requests++;
    assert.equal(request.headers['proxy-authorization'], undefined);
    response.end('scope fixture');
  });
  const port = await listen(target, '127.0.0.1');
  const bridge = createBrowserEgress({
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  const first = await bridge.open();
  const second = await bridge.open();
  const request = (authorization?: string) =>
    new Promise<string>((resolve, reject) => {
      const proxy = new URL(first.server);
      const socket = connect(Number(proxy.port), proxy.hostname, () =>
        socket.write(
          `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}Connection: close\r\n\r\n`,
        ),
      );
      const chunks: Buffer[] = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('error', reject);
      socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
    });
  const auth = (lease: typeof first) =>
    'Basic ' +
    Buffer.from(lease.username + ':' + lease.password).toString('base64');
  try {
    assert.match(await request(), /^HTTP\/1.1 407/);
    assert.match(await request('Basic invalid-fixture'), /^HTTP\/1.1 407/);
    assert.equal(requests, 0);
    assert.match(await request(auth(first)), /scope fixture/);
    await first.close();
    assert.match(await request(auth(first)), /^HTTP\/1.1 407/);
    assert.match(await request(auth(second)), /scope fixture/);
    assert.equal(requests, 2);
  } finally {
    await first.close();
    await second.close();
    await bridge.close();
    await close(target);
  }
});

test('remote CDP requires an explicit browser-reachable egress endpoint', async () => {
  const runtime = createBrowserRuntime({
    cdpUrl: 'https://remote-browser.example/',
  });
  const scope = runtime.createScope({});
  try {
    await assert.rejects(
      scope.command('open', null, {}, signal()),
      /BROWSER_EGRESS_NOT_CONFIGURED/,
    );
  } finally {
    await scope.close();
    await runtime.close();
  }
});

test('browser WebRTC cannot send non-proxied UDP', async () => {
  const udp = createSocket('udp4');
  let packets = 0;
  udp.on('message', () => packets++);
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const port = udp.address().port;
  const expression = `(async () => {
    const peer = new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${port}'}]});
    try { peer.createDataChannel('fixture'); await peer.setLocalDescription(await peer.createOffer()); await new Promise(resolve => setTimeout(resolve, 800)); }
    finally { peer.close(); }
    return true;
  })()`;
  const browser = await chromium.launch({ headless: true });
  const runtime = createBrowserRuntime();
  const scope = runtime.createScope({});
  try {
    const control = await browser.newPage();
    await control.evaluate(expression);
    assert.ok(
      packets > 0,
      'unprotected Chromium must demonstrate the UDP bypass',
    );
    await browser.close();
    packets = 0;
    const { sessionId } = (await scope.command('open', null, {}, signal())) as {
      sessionId: string;
    };
    await scope.command('evaluate', sessionId, { expression }, signal());
    assert.equal(packets, 0, 'WebRTC bypassed the authenticated TCP egress');
  } finally {
    await scope.close();
    await runtime.close();
    await browser.close();
    udp.close();
  }
});

test('external Chromium without native network isolation is rejected', async () => {
  const probe = createServer();
  const port = await listen(probe, '127.0.0.1');
  await close(probe);
  const browser = await chromium.launch({
    headless: true,
    args: [`--remote-debugging-port=${port}`],
  });
  const runtime = createBrowserRuntime({ cdpUrl: `http://127.0.0.1:${port}` });
  const scope = runtime.createScope({});
  try {
    await assert.rejects(
      scope.command('open', null, {}, signal()),
      /BROWSER_EGRESS_UNSUPPORTED/,
    );
    assert.ok(
      browser.isConnected(),
      'refusal must disconnect only this CDP client',
    );
    const page = await browser.newPage();
    assert.equal(await page.evaluate('1 + 1'), 2);
  } finally {
    await scope.close();
    await runtime.close();
    await browser.close();
  }
});

test('egress startup failure and concurrent shutdown do not leave leases or listeners', async () => {
  const occupied = createServer();
  const port = await listen(occupied, '0.0.0.0');
  const conflict = createBrowserEgress({
    egressUrl: `http://127.0.0.1:${port}`,
  });
  try {
    await assert.rejects(conflict.open(), /BROWSER_UNAVAILABLE/);
  } finally {
    await conflict.close();
    await close(occupied);
  }
  for (let i = 0; i < 5; i++) {
    const bridge = createBrowserEgress({});
    const pending = bridge.open();
    const stopped = bridge.close();
    await assert.rejects(pending, /BROWSER_CANCELLED|BROWSER_UNAVAILABLE/);
    await stopped;
    await assert.rejects(bridge.open(), /BROWSER_CANCELLED/);
    await bridge.close();
  }
});

test('browser egress chains each source proxy to the checked address', async () => {
  const target = createServer((request, response) => {
    assert.equal(request.headers['proxy-authorization'], undefined);
    assert.equal(request.headers.host, 'scope.example');
    response.end('checked source proxy');
  });
  const targetPort = await listen(target, '127.0.0.1');
  const seen: string[][] = [[], []];
  const proxies = seen.map((requests, index) => {
    const proxy = createServer();
    proxy.on('connect', (request, client, head) => {
      requests.push(request.url!);
      assert.equal(
        request.headers['proxy-authorization'],
        'Basic ' + Buffer.from(`source-${index}:fixture`).toString('base64'),
      );
      assert.equal(request.url, '127.0.0.1:80');
      const upstream = connect(targetPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      client.on('error', () => upstream.destroy());
      client.on('close', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => client.destroy());
    });
    return proxy;
  });
  const ports = await Promise.all(
    proxies.map((proxy) => listen(proxy, '127.0.0.1')),
  );
  const lookupPorts: number[] = [];
  const bridge = createBrowserEgress({
    resolve: async (name, proxy) => {
      assert.equal(name, 'scope.example');
      assert.ok(proxy);
      lookupPorts.push(Number(new URL(proxy).port));
      return [{ address: '127.0.0.1', family: 4 }];
    },
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  try {
    for (const [index, port] of ports.entries()) {
      const lease = await bridge.open({
        server: `http://127.0.0.1:${port}`,
        username: `source-${index}`,
        password: 'fixture',
      });
      const endpoint = new URL(lease.server);
      const result = await new Promise<string>((resolve, reject) => {
        const client = connect(Number(endpoint.port), endpoint.hostname, () =>
          client.write(
            `GET http://scope.example/ HTTP/1.1\r\nHost: scope.example\r\nProxy-Authorization: Basic ${Buffer.from(lease.username + ':' + lease.password).toString('base64')}\r\nConnection: close\r\n\r\n`,
          ),
        );
        const chunks: Buffer[] = [];
        client.on('data', (chunk) => chunks.push(chunk));
        client.on('error', reject);
        client.on('close', () => resolve(Buffer.concat(chunks).toString()));
      });
      assert.match(result, /checked source proxy/);
      await lease.close();
    }
    assert.deepEqual(lookupPorts, ports);
    assert.deepEqual(seen, [['127.0.0.1:80'], ['127.0.0.1:80']]);
  } finally {
    await bridge.close();
    await Promise.all(proxies.map(close));
    await close(target);
  }
});

test('managed Obscura sends document and image traffic through its source egress', async (t) => {
  try {
    await promisify(execFile)('obscura', ['--version']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('Obscura executable is unavailable');
      return;
    }
    throw error;
  }
  let denied = 0;
  const privateServer = createServer((_request, response) => {
    denied++;
    response.end('<title>Wrong address</title>');
  });
  const port = await listen(privateServer, '127.0.0.1');
  const seen = new Set<string>();
  const checked = createServer((request, response) => {
    seen.add(request.url!);
    assert.equal(request.headers['proxy-authorization'], undefined);
    response.setHeader(
      'content-type',
      request.url === '/image' ? 'image/svg+xml' : 'text/html',
    );
    response.end(
      request.url === '/image'
        ? '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
        : '<title>Checked Obscura</title><img src="/image"><script>fetch("/fetch")</script>',
    );
  });
  await listen(checked, '::1', port);
  const runtime = createBrowserRuntime({
    provider: 'obscura',
    resolve: async () => [{ address: '::1', family: 6 }],
    privateNetworkAllowlist: async () => ['::1/128'],
  });
  const scopes = [runtime.createScope({}), runtime.createScope({})];
  try {
    const opened = await Promise.all(
      scopes.map(
        (scope) =>
          scope.command(
            'open',
            null,
            { url: `http://localhost:${port}/` },
            signal(),
          ) as Promise<{ sessionId: string }>,
      ),
    );
    for (const [index, { sessionId }] of opened.entries())
      assert.equal(
        await scopes[index]!.command(
          'evaluate',
          sessionId,
          { expression: 'document.title' },
          signal(),
        ),
        'Checked Obscura',
      );
    assert.equal(denied, 0);
    assert.ok(seen.has('/') && seen.has('/image') && seen.has('/fetch'));
    await scopes[0]!.close();
    assert.equal(
      await scopes[1]!.command(
        'evaluate',
        opened[1]!.sessionId,
        { expression: 'document.title' },
        signal(),
      ),
      'Checked Obscura',
    );
  } finally {
    await Promise.all(scopes.map((scope) => scope.close()));
    await runtime.close();
    await close(checked);
    await close(privateServer);
  }
});
