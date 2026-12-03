import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { createReportProxy } from '../../../scripts/report-proxy.ts';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
const path = '/report/11111111-1111-4111-8111-111111111111';

test('LAN report ingress preserves signed raw bytes and forwards methods and queries only to report paths', async () => {
  let calls = 0;
  const body = Buffer.from('<event>构建完成</event>\n');
  const signature =
    'sha1=' + createHmac('sha1', 'fixture-key').update(body).digest('hex');
  const backend = createServer(async (req, res) => {
    calls++;
    if (req.method === 'GET') {
      assert.equal(req.url, path + '?challenge=a%2Bb');
      res.writeHead(201, {
        'content-type': 'text/plain',
        'x-fixture': 'handshake',
      });
      res.end('a+b');
      return;
    }
    assert.equal(req.url, path);
    assert.equal(req.headers['x-signature'], signature);
    assert.equal(req.headers['content-type'], 'application/xml');
    assert.equal(req.headers['ce-type'], 'build.completed');
    assert.equal(req.headers['idempotency-key'], 'build-1');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), body);
    res.writeHead(202, { 'content-type': 'application/json' });
    res.end('{"accepted":true}');
  });
  const proxy = createReportProxy(await listen(backend));
  const origin = 'http://127.0.0.1:' + (await listen(proxy));
  try {
    const accepted = await fetch(origin + path, {
      method: 'POST',
      headers: {
        'x-signature': signature,
        'content-type': 'application/xml',
        'ce-type': 'build.completed',
        'idempotency-key': 'build-1',
        cookie: 'fixture=not-forwarded',
      },
      body: new Uint8Array(body),
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { accepted: true });
    for (const target of [
      '/api/settings',
      '/mcp',
      '/health',
      path + '/token',
      '/report/%2e%2e/api/settings',
    ]) {
      assert.equal(
        (await fetch(origin + target, { method: 'POST' })).status,
        404,
      );
    }
    const challenge = await fetch(origin + path + '?challenge=a%2Bb');
    assert.equal(challenge.status, 201);
    assert.equal(challenge.headers.get('x-fixture'), 'handshake');
    assert.equal(await challenge.text(), 'a+b');
    assert.equal(calls, 2);
    await close(backend);
    const failed = await fetch(origin + path, { method: 'POST', body: '{}' });
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), {
      error: 'REPORT_BACKEND_UNAVAILABLE',
    });
  } finally {
    await close(proxy);
    if (backend.listening) await close(backend);
  }
});

test('LAN report ingress limits both declared and chunked bodies before forwarding', async () => {
  let calls = 0;
  const backend = createServer((_req, res) => {
    calls++;
    res.end('{}');
  });
  const proxy = createReportProxy(await listen(backend));
  const port = await listen(proxy);
  try {
    assert.equal(
      (
        await fetch('http://127.0.0.1:' + port + path, {
          method: 'POST',
          body: 'x'.repeat(256 * 1024 + 1),
        })
      ).status,
      413,
    );
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: 'POST',
          headers: { 'transfer-encoding': 'chunked' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.on('error', reject);
      req.write(Buffer.alloc(128 * 1024));
      req.end(Buffer.alloc(129 * 1024));
    });
    assert.equal(status, 413);
    assert.equal(calls, 0);
  } finally {
    await close(proxy);
    await close(backend);
  }
});
