import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { createBrowserRuntime } from '../src/host/index.ts';

const signal = () => new AbortController().signal;

test('browser network policy covers popup requests and WebSocket connections', async () => {
  let requests = 0;
  let upgrades = 0;
  let allowed = false;
  const server = createServer((_request, response) => {
    requests++;
    response.end('<title>Private destination</title>');
  });
  server.on('upgrade', (request, socket) => {
    upgrades++;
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => (allowed ? ['127.0.0.1/32'] : []),
  });
  const scope = runtime.createScope({});
  try {
    const { sessionId } = (await scope.command('open', null, {}, signal())) as {
      sessionId: string;
    };
    await scope.command(
      'evaluate',
      sessionId,
      {
        expression: `(async () => { const popup = window.open('http://127.0.0.1:${port}/popup'); await new Promise(resolve => setTimeout(resolve, 300)); popup?.close(); return true; })()`,
      },
      signal(),
    );
    assert.equal(requests, 0, 'popup bypassed host destination policy');
    const connect = () =>
      scope.command(
        'evaluate',
        sessionId,
        {
          expression: `new Promise(resolve => { const socket = new WebSocket('ws://127.0.0.1:${port}/socket'); socket.onopen = () => { resolve('open'); socket.close(); }; socket.onerror = () => resolve('blocked'); setTimeout(() => { socket.close(); resolve('blocked'); }, 500); })`,
        },
        signal(),
      );
    assert.equal(await connect(), 'blocked');
    assert.equal(upgrades, 0, 'WebSocket bypassed host destination policy');
    allowed = true;
    assert.equal(await connect(), 'open');
    assert.equal(upgrades, 1);
  } finally {
    await scope.close();
    await runtime.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('browser Service Workers cannot issue requests outside the destination policy', async () => {
  let allowed = true;
  let workerRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === '/entry') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<title>Worker policy fixture</title>');
    } else {
      workerRequests++;
      response.writeHead(200, { 'content-type': 'application/javascript' });
      response.end(
        "self.addEventListener('install', event => event.waitUntil(fetch('/private')));",
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => (allowed ? ['127.0.0.1/32'] : []),
  });
  const scope = runtime.createScope({});
  try {
    const { sessionId } = (await scope.command(
      'open',
      null,
      { url: base + '/entry' },
      signal(),
    )) as { sessionId: string };
    allowed = false;
    const registrations = await scope.command(
      'evaluate',
      sessionId,
      {
        expression: `(async () => { await navigator.serviceWorker.register('/worker.js').catch(() => {}); return (await navigator.serviceWorker.getRegistrations()).length; })()`,
      },
      signal(),
    );
    assert.equal(registrations, 0);
    assert.equal(workerRequests, 0);
  } finally {
    await scope.close();
    await runtime.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('browser downloads strip explicit credentials across origins and preserve response cookies for later hops', async () => {
  let headers: import('node:http').IncomingHttpHeaders | undefined;
  const destination = createServer((request, response) => {
    headers = request.headers;
    response.end('downloaded');
  });
  await new Promise<void>((resolve) =>
    destination.listen(0, '127.0.0.1', resolve),
  );
  const destinationPort = (
    destination.address() as import('node:net').AddressInfo
  ).port;
  const origin = createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, {
        location: `http://127.0.0.1:${destinationPort}/file`,
      });
    } else if (request.url === '/cookie') {
      response.writeHead(302, {
        location: '/cookie-file',
        'set-cookie': 'download-session=issued; Path=/; HttpOnly',
      });
    } else if (request.url === '/cookie-file') {
      response.end(request.headers.cookie);
      return;
    }
    response.end();
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(origin.address() as import('node:net').AddressInfo).port}`;
  const saved: string[] = [];
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  const scope = runtime.createScope({
    assets: {
      save: async (input) => {
        saved.push(input.bytes.toString());
        return {
          assetId: 'a'.repeat(64),
          sha256: 'a'.repeat(64),
          bytes: input.bytes.length,
          contentType: input.contentType,
          sourceId: null,
          sourceUrl: input.sourceUrl,
          createdAt: new Date().toISOString(),
          storagePath: '',
        };
      },
      get: async () => undefined,
    },
  });
  try {
    const { sessionId } = (await scope.command('open', null, {}, signal())) as {
      sessionId: string;
    };
    await scope.command(
      'download',
      sessionId,
      {
        url: base + '/start',
        headers: {
          Authorization: 'fixture-only',
          Cookie: 'explicit=fixture-only',
        },
      },
      signal(),
    );
    assert.equal(headers?.authorization, undefined);
    assert.equal(headers?.cookie, undefined);
    await scope.command(
      'download',
      sessionId,
      { url: base + '/cookie' },
      signal(),
    );
    assert.deepEqual(saved, ['downloaded', 'download-session=issued']);
    const cookies = await scope.command('cookies', sessionId, {}, signal());
    assert.ok(
      Array.isArray(cookies) &&
        cookies.some(
          (cookie) =>
            cookie &&
            typeof cookie === 'object' &&
            !Array.isArray(cookie) &&
            cookie.name === 'download-session' &&
            cookie.httpOnly === true,
        ),
    );
  } finally {
    await scope.close();
    await runtime.close();
    await Promise.all(
      [origin, destination].map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  }
});

test('browser downloads enforce the byte limit while receiving and share one deadline across redirects', async () => {
  let sent = 0;
  let stopped!: () => void;
  const closed = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/redirect/')) {
      const hop = Number(request.url.split('/').at(-1));
      const timer = setTimeout(() => {
        if (hop)
          response.writeHead(302, { location: '/redirect/' + (hop - 1) });
        response.end('done');
      }, 80);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    const timer = setInterval(() => {
      sent++;
      response.write(Buffer.alloc(1024));
      if (sent === 30) {
        clearInterval(timer);
        response.end();
      }
    }, 10);
    response.on('close', () => {
      clearInterval(timer);
      stopped();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  let writes = 0;
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  const scope = runtime.createScope({
    assets: {
      save: async (input) => {
        writes++;
        return {
          assetId: 'a'.repeat(64),
          sha256: 'a'.repeat(64),
          bytes: input.bytes.length,
          contentType: input.contentType,
          sourceId: null,
          sourceUrl: input.sourceUrl,
          createdAt: new Date().toISOString(),
          storagePath: '',
        };
      },
      get: async () => undefined,
    },
  });
  try {
    const { sessionId } = (await scope.command('open', null, {}, signal())) as {
      sessionId: string;
    };
    await assert.rejects(
      scope.command(
        'download',
        sessionId,
        { url: base + '/large', maxBytes: 512 },
        signal(),
      ),
      /BROWSER_RESULT_TOO_LARGE/,
    );
    await closed;
    assert.ok(
      sent < 30,
      `download read the entire oversized body (${sent} chunks)`,
    );
    await assert.rejects(
      scope.command(
        'download',
        sessionId,
        { url: base + '/redirect/3', timeoutMs: 150 },
        signal(),
      ),
      /BROWSER_TIMEOUT/,
    );
    assert.equal(writes, 0);
  } finally {
    await scope.close();
    await runtime.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('browser downloads are cancelled by the caller, page close and scope close', async () => {
  let started!: () => void;
  const server = createServer((_request, response) => {
    const timer = setTimeout(() => response.end('late download'), 500);
    response.on('close', () => clearTimeout(timer));
    started();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  let saved = 0;
  const runtime = createBrowserRuntime({
    headless: true,
    privateNetworkAllowlist: async () => ['127.0.0.1/32'],
  });
  const scope = runtime.createScope({
    assets: {
      save: async () => {
        saved++;
        throw new Error('unexpected late write');
      },
      get: async () => undefined,
    },
  });
  try {
    for (const mode of ['caller', 'page', 'scope']) {
      const { sessionId } = (await scope.command(
        'open',
        null,
        {},
        signal(),
      )) as { sessionId: string };
      const controller = new AbortController();
      const receiving = new Promise<void>((resolve) => {
        started = resolve;
      });
      const download = assert.rejects(
        scope.command(
          'download',
          sessionId,
          { url: base, timeoutMs: 2000 },
          controller.signal,
        ),
        /BROWSER_CANCELLED/,
      );
      await receiving;
      if (mode === 'caller') controller.abort();
      else if (mode === 'page')
        await scope.command('close', sessionId, {}, signal());
      else await scope.close();
      await download;
    }
    assert.equal(saved, 0);
  } finally {
    await scope.close();
    await runtime.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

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

for(const reason of ['timeout','cancel'] as const)
test(`browser evaluate releases a never-settling page promise on ${reason}`,{timeout:10000},async()=>{
  const runtime=createBrowserRuntime({headless:true,defaultTimeoutMs:1000});const scope=runtime.createScope({});const controller=new AbortController();
  let pending:Promise<unknown>|undefined;
  try{
    const {sessionId}=await scope.command('open',null,{},signal()) as {sessionId:string};
    pending=scope.command('evaluate',sessionId,{expression:'new Promise(() => {})',timeoutMs:100},controller.signal).then(value=>({value}),error=>({error}));
    if(reason==='cancel')setTimeout(()=>controller.abort(),50);
    const result=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('still-running'),500))]);
    assert.notEqual(result,'still-running','page.evaluate has no Playwright timeout of its own');
    assert.match(String((result as {error?:unknown}).error),reason==='timeout'?/BROWSER_TIMEOUT/:/BROWSER_CANCELLED/);
  }finally{controller.abort();await scope.close();await pending;await runtime.close();}
});

test('cancelling a screenshot drains an already started asset write and keeps cancellation',async()=>{
  const entered=Promise.withResolvers<void>();const release=Promise.withResolvers<void>();const controller=new AbortController();let saved=false;
  const runtime=createBrowserRuntime({headless:true});
  const scope=runtime.createScope({assets:{get:async()=>undefined,save:async input=>{entered.resolve();await release.promise;saved=true;return {assetId:'a'.repeat(64),sha256:'a'.repeat(64),bytes:input.bytes.length,contentType:'image/png',sourceId:null,sourceUrl:'https://fixture.example/',createdAt:new Date().toISOString(),storagePath:''};}}});
  let pending:Promise<unknown>|undefined;
  try{
    const {sessionId}=await scope.command('open',null,{},signal()) as {sessionId:string};
    let settled=false;pending=scope.command('screenshot',sessionId,{},controller.signal).then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});
    await entered.promise;controller.abort();await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(settled,false);
    release.resolve();const result=await pending as {error?:unknown};assert.match(String(result.error),/BROWSER_CANCELLED/);assert.equal(saved,true);
  }finally{release.resolve();await pending;await scope.close();await runtime.close();}
});
