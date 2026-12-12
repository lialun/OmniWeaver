import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { createBrowserRuntime } from '../src/host/index.ts';

const signal = () => new AbortController().signal;

test('new sessions reconnect after the browser disconnects without reviving old sessions', async () => {
  const portServer = createServer();
  await new Promise<void>((resolve) =>
    portServer.listen(0, '127.0.0.1', resolve),
  );
  const address = portServer.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve) => portServer.close(() => resolve()));
  const launch = () =>
    chromium.launch({
      headless: true,
      args: [
        `--remote-debugging-port=${address.port}`,
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-quic',
        '--enable-automation',
      ],
    });
  let browser = await launch();
  const runtime = createBrowserRuntime({
    cdpUrl: `http://127.0.0.1:${address.port}`,
  });
  const oldScope = runtime.createScope({});
  const nextScopes = [runtime.createScope({}), runtime.createScope({})];
  try {
    const first = (await oldScope.command('open', null, {}, signal())) as {
      sessionId: string;
    };
    await browser.close();
    browser = await launch();
    await assert.rejects(
      oldScope.command(
        'evaluate',
        first.sessionId,
        { expression: '1' },
        signal(),
      ),
      /BROWSER_SESSION_LOST/,
    );
    assert.equal(
      await oldScope.command('close', first.sessionId, {}, signal()),
      null,
    );
    const opened = await Promise.all(
      nextScopes.map((scope) => scope.command('open', null, {}, signal())),
    );
    for (const [index, value] of opened.entries()) {
      const { sessionId } = value as { sessionId: string };
      assert.equal(
        await nextScopes[index].command(
          'evaluate',
          sessionId,
          { expression: '21 * 2' },
          signal(),
        ),
        42,
      );
    }
    await oldScope.close();
    const { sessionId } = opened[0] as { sessionId: string };
    assert.equal(
      await nextScopes[0].command(
        'evaluate',
        sessionId,
        { expression: '6 * 7' },
        signal(),
      ),
      42,
    );
  } finally {
    await Promise.all([
      oldScope.close(),
      ...nextScopes.map((scope) => scope.close()),
    ]);
    await runtime.close();
    await browser.close();
  }
});

test('a filtered response is captured after the browser network log fills', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/entry') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<title>Network fixture</title>');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ path: request.url }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  const scope = runtime.createScope({});
  try {
    const { sessionId } = (await scope.command(
      'open',
      null,
      {
        url: `http://127.0.0.1:${address.port}/entry`,
        capture: { urlIncludes: '/details', includeBody: true },
      },
      signal(),
    )) as { sessionId: string };
    await scope.command(
      'evaluate',
      sessionId,
      {
        expression: `(async () => {
        for (let i = 0; i < 108; i++) await (await fetch('/noise/' + i)).text();
        await (await fetch('/details')).text();
        return true;
      })()`,
      },
      signal(),
    );
    await scope.command(
      'waitFor',
      sessionId,
      { loadState: 'networkidle' },
      signal(),
    );
    const records = await scope.command(
      'network',
      sessionId,
      { limit: 100 },
      signal(),
    );
    assert.ok(Array.isArray(records));
    assert.equal(records.length, 100);
    assert.ok(
      records.some(
        (record) =>
          record &&
          typeof record === 'object' &&
          !Array.isArray(record) &&
          record.body === '{"path":"/details"}',
      ),
    );
  } finally {
    await scope.close();
    await runtime.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('browser proxies cannot bypass unresolved, Fake-IP or private destination checks', async () => {
  for (const resolve of [
    async () => {
      throw new Error('fixture DNS failure');
    },
    async () => [{ address: '198.18.0.1', family: 4 }],
    async () => [{ address: '10.0.0.1', family: 4 }],
  ]) {
    const runtime = createBrowserRuntime({ resolve });
    const scope = runtime.createScope({
      proxy: { server: 'http://127.0.0.1:8080' },
    });
    try {
      await assert.rejects(
        scope.command(
          'open',
          null,
          { url: 'https://destination.example/', provider: 'chrome' },
          signal(),
        ),
        /NETWORK_DENIED/,
      );
    } finally {
      await scope.close();
      await runtime.close();
    }
  }
});

test('browser rejects malformed host-managed cookies before starting a session', async () => {
  const runtime = createBrowserRuntime({ headless: true });
  const scope = runtime.createScope({
    cookies: async () => [{ name: 'missing-domain-and-url', value: 'x' }],
  });
  try {
    await assert.rejects(
      scope.command('open', null, {}, signal()),
      /BROWSER_SESSION_INVALID/,
    );
  } finally {
    await scope.close();
    await runtime.close();
  }
});

test('browser sessions open, evaluate, fill, press, extract, wait for network idle and close', async (t) => {
  const runtime = createBrowserRuntime({
    headless: true,
    provider: 'obscura',
    executable: '/nonexistent-obscura-fixture',
  });
  const scope = runtime.createScope({
    provider: 'chromium',
    sourceUrl: 'https://example.com/',
    cookies: async () => [
      { name: '', value: 'fixture-cookie', domain: 'example.com', path: '/' },
    ],
  });
  const defaultScope = runtime.createScope({});
  try {
    let opened;
    try {
      opened = (await scope.command(
        'open',
        null,
        { provider: 'obscura' },
        signal(),
      )) as { sessionId: string };
    } catch (error) {
      if (error instanceof Error && error.message === 'BROWSER_UNAVAILABLE') {
        t.skip('Playwright Chromium is not installed');
        return;
      }
      throw error;
    }
    const id = opened.sessionId;
    assert.match(id, /^[0-9a-f-]{36}$/);
    const cookies = await scope.command('cookies', id, {}, signal());
    assert.ok(Array.isArray(cookies));
    assert.ok(
      cookies.some(
        (cookie) =>
          cookie &&
          typeof cookie === 'object' &&
          !Array.isArray(cookie) &&
          cookie.name === '' &&
          cookie.value === 'fixture-cookie',
      ),
    );
    await assert.rejects(
      scope.command('open', null, { provider: 'unsupported' }, signal()),
      /INVALID_BROWSER_ARGUMENT/,
    );
    await assert.rejects(
      defaultScope.command('open', null, {}, signal()),
      /BROWSER_UNAVAILABLE/,
    );
    assert.equal(
      await scope.command('evaluate', id, { expression: '1 + 1' }, signal()),
      2,
    );
    const input = JSON.parse(
      '{"text":"quotes\\\" and ) ; throw new Error(\\\"input executed\\\"); //","__proto__":{"test":true}}',
    );
    assert.deepEqual(
      await scope.command(
        'evaluateWithInput',
        id,
        {
          expression:
            'async (input) => ({ text: input.text, ownsProto: Object.hasOwn(input, "__proto__"), page: typeof document })',
          input,
        },
        signal(),
      ),
      { text: input.text, ownsProto: true, page: 'object' },
    );
    await scope.command(
      'evaluate',
      id,
      {
        expression: 'document.body.innerHTML = "<p class=\\"row\\">hello</p>"',
      },
      signal(),
    );
    assert.deepEqual(
      await scope.command(
        'extract',
        id,
        {
          selector: '.row',
          fields: { text: { text: true }, html: { html: true } },
        },
        signal(),
      ),
      [{ text: 'hello', html: 'hello' }],
    );
    await scope.command(
      'evaluate',
      id,
      {
        expression: `document.body.innerHTML = '<input id="field">'; document.querySelector('#field').addEventListener('keydown', (event) => { document.title = event.key }); true`,
      },
      signal(),
    );
    await scope.command(
      'fill',
      id,
      { selector: '#field', value: 'hello' },
      signal(),
    );
    assert.equal(
      await scope.command(
        'evaluate',
        id,
        { expression: `document.querySelector('#field').value` },
        signal(),
      ),
      'hello',
    );
    await scope.command('press', id, { key: 'Enter' }, signal());
    assert.equal(
      await scope.command(
        'evaluate',
        id,
        { expression: 'document.title' },
        signal(),
      ),
      'Enter',
    );
    await scope.command(
      'waitFor',
      id,
      { loadState: 'networkidle', timeoutMs: 1000 },
      signal(),
    );
    await scope.command('close', id, {}, signal());
    await assert.rejects(
      scope.command('evaluate', id, { expression: '1' }, signal()),
      /BROWSER_SESSION_NOT_FOUND/,
    );
  } finally {
    await scope.close();
    await defaultScope.close();
    await runtime.close();
  }
});

test('source-bound browser frames use explicit origins without widening top-level navigation', async () => {
  let blockedHits = 0;
  const forbidden = createServer((_req, res) => {
    blockedHits++;
    res.end('forbidden frame');
  });
  const embedded = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<input id="question"><button id="send" onclick="document.getElementById(\'answer\').textContent=document.getElementById(\'question\').value">Send</button><p id="answer"></p>',
    );
  });
  await Promise.all(
    [forbidden, embedded].map(
      (s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', r)),
    ),
  );
  const origin = (server: ReturnType<typeof createServer>) =>
    'http://127.0.0.1:' +
    (server.address() as import('node:net').AddressInfo).port;
  const frameOrigin = origin(embedded),
    forbiddenOrigin = origin(forbidden);
  const main = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<iframe src="' +
        frameOrigin +
        '/panel"></iframe><iframe src="' +
        forbiddenOrigin +
        '/private"></iframe>',
    );
  });
  await new Promise<void>((r) => main.listen(0, '127.0.0.1', r));
  const mainOrigin = origin(main);
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  const scope = runtime.createScope({
    sourceUrl: mainOrigin,
    navigationOrigin: mainOrigin,
    frameOrigins: [frameOrigin],
  });
  try {
    const { sessionId } = (await scope.command(
      'open',
      null,
      { url: mainOrigin + '/entry' },
      signal(),
    )) as { sessionId: string };
    await scope.command(
      'waitFor',
      sessionId,
      { selector: '#question', frameUrlIncludes: frameOrigin + '/panel' },
      signal(),
    );
    await scope.command(
      'fill',
      sessionId,
      {
        selector: '#question',
        value: 'Complete answer',
        frameUrlIncludes: frameOrigin + '/panel',
      },
      signal(),
    );
    await scope.command(
      'click',
      sessionId,
      { selector: '#send', frameUrlIncludes: frameOrigin + '/panel' },
      signal(),
    );
    const answer = await scope.command(
      'frameEvaluate',
      sessionId,
      {
        urlIncludes: frameOrigin + '/panel',
        expression: 'document.querySelector("#answer").innerText',
      },
      signal(),
    );
    assert.equal(answer, 'Complete answer');
    assert.equal(
      blockedHits,
      0,
      'an ungranted frame origin never receives a request',
    );
    await assert.rejects(
      scope.command(
        'frameEvaluate',
        sessionId,
        { urlIncludes: forbiddenOrigin, expression: 'document.body.innerText' },
        signal(),
      ),
      /BROWSER_FRAME_NOT_FOUND|NETWORK_DENIED/,
    );
    await assert.rejects(
      scope.command(
        'goto',
        sessionId,
        { url: frameOrigin + '/outside', timeoutMs: 2000 },
        signal(),
      ),
      /BROWSER_OPERATION_FAILED|BROWSER_TIMEOUT/,
    );
  } finally {
    await scope.close();
    await runtime.close();
    await Promise.all(
      [main, embedded, forbidden].map(
        (s) => new Promise<void>((r) => s.close(() => r())),
      ),
    );
  }
});
