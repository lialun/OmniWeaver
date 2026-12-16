import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { SdkError } from '@omniweaver/collector-sdk/host';
import type { BrowserScopeOptions } from '@omniweaver/collector-sdk/host';
import { CollectionError } from '@omniweaver/collector-engine';
import { createPlatformBrowserService } from '../src/browser/service.ts';

function fixture(
  evaluate?: (expression: string) => unknown,
  proxyUrl?: string,
  sourceUrl?: string,
) {
  const scopes: BrowserScopeOptions[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const commands: Array<{ action: string; args: unknown }> = [];
  let failure: string | undefined;
  let closed = 0;
  const scope = {
    async command(
      action: string,
      _session: string | null,
      args: unknown,
      signal?: AbortSignal,
    ) {
      signals.push(signal);
      commands.push({ action, args });
      if (failure) throw new SdkError(failure);
      if (action === 'open') return { sessionId: 'host-page' };
      if (action === 'evaluate' && evaluate)
        return evaluate((args as { expression: string }).expression);
      if (action === 'evaluate')
        return { url: 'https://example.com/', title: 'Example' };
      return null;
    },
    async close() {
      closed++;
    },
  };
  // Anonymous research does not access stores; these dependencies are unused.
  const service = createPlatformBrowserService({
    runtime: {
      createScope: (options: BrowserScopeOptions) => {
        scopes.push(options);
        return scope;
      },
      close: async () => {},
    },
    proxyProvider: async () => proxyUrl,
    assets: {},
    engine: {
      store: {
        getSource: async (id: string) =>
          sourceUrl ? { id, url: sourceUrl } : undefined,
      },
    },
    secrets: {},
  } as unknown as Parameters<typeof createPlatformBrowserService>[0]);
  return {
    service,
    scopes,
    signals,
    commands,
    setFailure: (value?: string) => {
      failure = value;
    },
    closed: () => closed,
  };
}

for (const quota of ['client', 'global'] as const) {
  test(`browser ${quota} quota includes sessions still opening`, async () => {
    const release = Promise.withResolvers<void>();
    const f = fixture(async () => {
      await release.promise;
      return { title: 'Fixture' };
    });
    const limit = quota === 'client' ? 3 : 6;
    const opens = Array.from({ length: limit + 1 }, (_, i) =>
      f.service
        .open(
          { url: 'https://example.com/' },
          quota === 'client' ? 'owner' : `client:${i % 3}`,
        )
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        ),
    );
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        f.scopes.length,
        limit,
        'preparation must reserve capacity before awaiting backend work',
      );
      release.resolve();
      const results = await Promise.all(opens);
      assert.equal(results.filter((r) => 'value' in r).length, limit);
      assert.equal(
        results.filter((r) => 'error' in r && r.error.code === 'BROWSER_LIMIT')
          .length,
        1,
      );
    } finally {
      release.resolve();
      await Promise.all(opens);
      for (const id of ['owner', 'client:0', 'client:1', 'client:2'])
        await f.service.closeClient(id);
    }
  });
}

test('idle browser sessions expire without another caller and activity refreshes only the idle deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = fixture();
  const opened = await f.service.open({ url: 'https://example.com/' }, 'owner');
  try {
    t.mock.timers.tick(4 * 60_000);
    await f.service.command(opened.sessionId, 'owner', 'snapshot', {});
    t.mock.timers.tick(4 * 60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.closed(), 0);
    t.mock.timers.tick(60_001);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      f.closed(),
      1,
      'a caller must not be needed to release an idle browser',
    );
    await assert.rejects(
      f.service.command(opened.sessionId, 'owner', 'snapshot', {}),
      { code: 'BROWSER_SESSION_UNAVAILABLE' },
    );
  } finally {
    await f.service.closeClient('owner');
  }
});

test('browser absolute lifetime still expires under regular activity', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = fixture();
  const opened = await f.service.open({ url: 'https://example.com/' }, 'owner');
  try {
    for (let i = 0; i < 7; i++) {
      t.mock.timers.tick(4 * 60_000);
      await f.service.command(opened.sessionId, 'owner', 'snapshot', {});
    }
    t.mock.timers.tick(2 * 60_000 + 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.closed(), 1);
  } finally {
    await f.service.closeClient('owner');
  }
});

test('closing a browser client drains pending opens instead of publishing a late session', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture(async () => {
    entered.resolve();
    await release.promise;
    return { title: 'Fixture' };
  });
  const opening = f.service.open({ url: 'https://example.com/' }, 'owner').then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  let closing: Promise<void> | undefined;
  try {
    await entered.promise;
    let closed = false;
    closing = f.service.closeClient('owner').then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    release.resolve();
    const result = await opening;
    await closing;
    assert.ok(
      'error' in result,
      'cancelled preparation cannot publish a browser handle',
    );
    assert.equal(f.closed(), 1);
    const next = await f.service.open({ url: 'https://example.com/' }, 'owner');
    await f.service.close(next.sessionId, 'owner');
    assert.equal(f.closed(), 2, 'released preparation capacity can be reused');
  } finally {
    release.resolve();
    await opening;
    await closing;
    await f.service.closeClient('owner');
  }
});

test('browser client cleanup waits for an admitted command after cancelling its scope', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture(async (expression) => {
    if (expression.includes('const root')) {
      entered.resolve();
      await release.promise;
    }
    return { title: 'Fixture' };
  });
  const opened = await f.service.open({ url: 'https://example.com/' }, 'owner');
  const command = f.service
    .command(opened.sessionId, 'owner', 'snapshot', {})
    .then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
  let closing: Promise<void> | undefined;
  try {
    await entered.promise;
    let closed = false;
    closing = f.service.closeClient('owner').then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.closed(), 1);
    assert.equal(
      closed,
      false,
      'closing a scope alone does not settle an already admitted host command',
    );
    release.resolve();
    assert.ok('error' in (await command));
    await closing;
  } finally {
    release.resolve();
    await command;
    await closing;
    await f.service.shutdown();
  }
});

test('browser service shutdown clears session timers and permanently stops admission', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const f = fixture();
  await f.service.open({ url: 'https://example.com/' }, 'owner');
  await Promise.all([f.service.shutdown(), f.service.shutdown()]);
  assert.equal(f.closed(), 1);
  t.mock.timers.tick(31 * 60_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.closed(), 1);
  await assert.rejects(
    f.service.open({ url: 'https://example.com/' }, 'owner'),
    { code: 'BROWSER_SESSION_UNAVAILABLE' },
  );
  assert.equal(f.scopes.length, 1);
});

test(
  'closing a browser cancels a host delay without waiting for its timeout',
  { timeout: 2000 },
  async () => {
    const f = fixture();
    const opened = await f.service.open(
      { url: 'https://example.com/' },
      'owner',
    );
    const waiting = f.service
      .command(opened.sessionId, 'owner', 'waitFor', { timeMs: 10_000 })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await f.service.closeClient('owner');
      assert.ok('error' in (await waiting));
    } finally {
      await f.service.shutdown();
      await waiting;
    }
  },
);

test('a source browser used by a workflow stays on the source origin and exposes visible page actions', async () => {
  const f = fixture(undefined, undefined, 'https://example.com/feed');
  const client = 'task:fixture';
  await assert.rejects(
    f.service.open({ sourceId: 'source', url: 'https://example.org/' }, client),
    (error: unknown) =>
      error instanceof CollectionError && error.code === 'TASK_RESOURCE_DENIED',
  );
  const browser = await f.service.open(
    { sourceId: 'source', url: 'https://example.com/read' },
    client,
  );
  try {
    assert.equal(f.scopes[0].navigationOrigin, 'https://example.com');
    for (const [action, args] of [
      ['navigate', { url: 'https://example.org/' }],
      ['evaluate', { expression: 'document.body.innerText' }],
      ['network', {}],
    ] as const) {
      await assert.rejects(
        f.service.command(browser.sessionId, client, action, args),
        (error: unknown) =>
          error instanceof CollectionError &&
          error.code === 'TASK_RESOURCE_DENIED',
      );
    }
    await f.service.command(browser.sessionId, client, 'click', {
      selector: '#submit',
    });
    assert.ok(f.commands.some((command) => command.action === 'click'));
  } finally {
    await f.service.closeClient(client);
  }
});

test('research browser evaluates page information, snapshots and quoted search text as JSON expressions', async () => {
  const page = {
    location: { href: 'https://example.com/' },
    document: {
      title: 'Example',
      body: { innerText: 'Alpha "quoted" article' },
      querySelectorAll: () => [],
    },
  };
  const f = fixture((expression) => {
    const serialized = JSON.stringify(runInNewContext(expression, page));
    // Obscura evaluates function strings as function handles, not invocations.
    if (serialized === undefined)
      throw new SdkError('BROWSER_RESULT_TOO_LARGE');
    return JSON.parse(serialized);
  });
  const opened = await f.service.open({ url: 'https://example.com/' }, 'owner');
  try {
    assert.equal(opened.title, 'Example');
    const snapshot = (await f.service.command(
      opened.sessionId,
      'owner',
      'snapshot',
      {},
    )) as { text: string };
    assert.equal(snapshot.text, page.document.body.innerText);
    const found = (await f.service.command(opened.sessionId, 'owner', 'find', {
      text: '"quoted"',
    })) as { found: boolean };
    assert.equal(found.found, true);
    const unmatched = (await f.service.command(
      opened.sessionId,
      'owner',
      'find',
      { text: '\"); throw new Error("needle is data"); //' },
    )) as { found: boolean };
    assert.equal(unmatched.found, false);
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
});

test('research snapshots resolve HTML and SVG href attributes to string URLs', async () => {
  const anchor = (text: string, href: unknown, attribute: string | null) => ({
    textContent: text,
    href,
    getAttribute: () => attribute,
  });
  const page = {
    URL,
    location: { href: 'https://example.com/research/' },
    document: {
      title: 'Research diagram',
      baseURI: 'https://example.com/articles/',
      body: { innerText: 'A paper with an SVG citation' },
      querySelectorAll: () => [
        anchor('Paper', 'https://example.com/articles/paper', 'paper'),
        anchor('Citation', { baseVal: '/citation' }, '/citation'),
        anchor('Empty anchor', undefined, null),
        anchor('Malformed', {}, 'https://['),
      ],
    },
  };
  const f = fixture((expression) =>
    JSON.parse(JSON.stringify(runInNewContext(expression, page))),
  );
  const opened = await f.service.open({ url: page.location.href }, 'owner');
  try {
    const snapshot = (await f.service.command(
      opened.sessionId,
      'owner',
      'snapshot',
      {},
    )) as {
      links: Array<{ text: string; href: string }>;
    };
    assert.deepEqual(snapshot.links, [
      { text: 'Paper', href: 'https://example.com/articles/paper' },
      { text: 'Citation', href: 'https://example.com/citation' },
    ]);
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
});

test('workflow snapshots read a selected response beyond old page history and expose complete text pagination', async () => {
  const answer = 'Current response. '.repeat(1400) + 'END OF RESPONSE';
  const selector = '[data-answer="latest"]';
  const page = {
    location: { href: 'https://example.com/chat' },
    document: {
      title: 'Conversation',
      body: { innerText: 'Old conversation. '.repeat(2000) + answer },
      querySelector: (value: string) =>
        value === selector ? { innerText: answer } : null,
    },
  };
  const f = fixture(
    (expression) =>
      JSON.parse(JSON.stringify(runInNewContext(expression, page))),
    undefined,
    'https://example.com/feed',
  );
  const client = 'task:fixture';
  const opened = await f.service.open(
    { sourceId: 'source', url: page.location.href },
    client,
  );
  try {
    let text = '';
    let offset: number | null = 0;
    while (offset !== null) {
      const snapshot = (await f.service.command(
        opened.sessionId,
        client,
        'snapshot',
        {
          selector,
          offset,
          limit: 20_000,
        },
      )) as {
        text: string;
        nextOffset: number | null;
        totalCharacters: number;
        found: boolean;
        links: unknown[];
      };
      assert.equal(snapshot.found, true);
      assert.equal(snapshot.totalCharacters, answer.length);
      assert.ok(snapshot.text.length <= 20_000);
      assert.deepEqual(snapshot.links, []);
      text += snapshot.text;
      offset = snapshot.nextOffset;
    }
    assert.equal(text, answer);
    const missing = (await f.service.command(
      opened.sessionId,
      client,
      'snapshot',
      {
        selector: '\"); throw new Error("selector is data"); //',
      },
    )) as { found: boolean; text: string; nextOffset: number | null };
    assert.equal(missing.found, false);
    assert.equal(missing.text, '');
    assert.equal(missing.nextOffset, null);
    await assert.rejects(
      f.service.command(opened.sessionId, client, 'evaluate', {
        expression: 'document.cookie',
      }),
      (error: unknown) =>
        error instanceof CollectionError &&
        error.code === 'TASK_RESOURCE_DENIED',
    );
  } finally {
    await f.service.close(opened.sessionId, client);
  }
});

test('anonymous research can use the explicit proxy route without loading source credentials', async () => {
  const f = fixture(undefined, 'http://127.0.0.1:9000');
  const opened = await f.service.open(
    { url: 'https://example.com/', useProxy: true, provider: 'chrome' },
    'repair:fixture',
  );
  assert.equal(f.scopes[0]?.proxy?.server, 'http://127.0.0.1:9000');
  assert.equal(f.scopes[0]?.sourceId, undefined);
  assert.equal(f.scopes[0]?.cookies, undefined);
  assert.equal(
    (f.commands[0]?.args as { provider?: string }).provider,
    'chrome',
  );
  await f.service.close(opened.sessionId, 'repair:fixture');
  const direct = await f.service.open({ url: 'https://example.com/' }, 'owner');
  assert.equal(
    f.scopes[1]?.proxy,
    undefined,
    'a configured proxy is never applied implicitly',
  );
  await f.service.close(direct.sessionId, 'owner');
  const missing = fixture();
  await assert.rejects(
    missing.service.open(
      { url: 'https://example.com/', useProxy: true },
      'owner',
    ),
    /PROXY_NOT_CONFIGURED/,
  );
  assert.equal(missing.scopes.length, 0);
});

test('research browser supports selector waits and bounded delay waits', async () => {
  const f = fixture();
  const opened = await f.service.open({ url: 'https://example.com/' }, 'owner');
  try {
    await f.service.command(opened.sessionId, 'owner', 'waitFor', {
      text: 'h1',
    });
    await f.service.command(opened.sessionId, 'owner', 'waitFor', {
      timeMs: 1,
    });
    assert.deepEqual(
      f.commands.filter((x) => x.action === 'waitFor').map((x) => x.args),
      [{ selector: 'h1' }],
    );
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
  assert.equal(f.closed(), 1);
});

test('source workflows forward explicit embedded-frame grants and bounded frame interactions', async () => {
  const f = fixture(undefined, undefined, 'https://example.com/feed');
  const client = 'task:fixture';
  const frameUrlIncludes = 'https://embedded.example.org/panel';
  const browser = await f.service.open(
    {
      sourceId: 'source',
      url: 'https://example.com/read',
      frameOrigins: ['https://embedded.example.org'],
    },
    client,
  );
  try {
    assert.deepEqual(f.scopes[0].frameOrigins, [
      'https://embedded.example.org',
    ]);
    await f.service.command(browser.sessionId, client, 'type', {
      selector: '#question',
      text: 'public question',
      frameUrlIncludes,
    });
    await f.service.command(browser.sessionId, client, 'click', {
      selector: '#send',
      frameUrlIncludes,
    });
    await f.service.command(browser.sessionId, client, 'waitFor', {
      text: '#answer',
      frameUrlIncludes,
    });
    await f.service.command(browser.sessionId, client, 'snapshot', {
      selector: '#answer',
      frameUrlIncludes,
      offset: 20,
      limit: 100,
    });
    assert.ok(
      f.commands.some(
        (x) =>
          x.action === 'fill' &&
          (x.args as { frameUrlIncludes: string }).frameUrlIncludes ===
            frameUrlIncludes,
      ),
    );
    const read = f.commands.find((x) => x.action === 'frameEvaluate');
    assert.equal(
      (read?.args as { urlIncludes: string }).urlIncludes,
      frameUrlIncludes,
    );
    const answer = 'Frame response. '.repeat(20);
    const snapshot = runInNewContext((read?.args as { expression: string }).expression, {
      document: { title: 'Frame fixture', querySelector: (selector: string) => selector === '#answer' ? { innerText: answer } : null },
      location: { origin: 'https://embedded.example.org', pathname: '/chat' },
    }) as { text: string; offset: number; nextOffset: number; totalCharacters: number };
    assert.equal(snapshot.text, answer.slice(20, 120));
    assert.equal(snapshot.offset, 20);
    assert.equal(snapshot.nextOffset, 120);
    assert.equal(snapshot.totalCharacters, answer.length);
    for (const action of ['evaluate', 'network'])
      await assert.rejects(
        f.service.command(browser.sessionId, client, action, {}),
        (error: unknown) =>
          error instanceof CollectionError &&
          error.code === 'TASK_RESOURCE_DENIED',
      );
    await assert.rejects(
      f.service.command(browser.sessionId, client, 'navigate', {
        url: frameUrlIncludes,
      }),
      (error: unknown) =>
        error instanceof CollectionError &&
        error.code === 'TASK_RESOURCE_DENIED',
    );
  } finally {
    await f.service.closeClient(client);
  }
});

test('bounded DOM activation refuses hidden and disabled source controls', async () => {
  let clicked = 0,
    disabled = false,
    hidden = false;
  const element = {
    matches: () => disabled,
    getAttribute: () => null,
    getClientRects: () => (hidden ? [] : [{}]),
    closest: () => null,
    click: () => {
      clicked++;
    },
  };
  const page = {
    location: { href: 'https://example.com/form' },
    document: {
      title: 'Form',
      querySelector: (selector: string) =>
        selector === '#submit' ? element : null,
    },
    getComputedStyle: () => ({ visibility: 'visible' }),
  };
  const f = fixture(
    (expression) =>
      JSON.parse(JSON.stringify(runInNewContext(expression, page))),
    undefined,
    'https://example.com/',
  );
  const client = 'task:fixture';
  const opened = await f.service.open(
    {
      sourceId: 'source',
      url: page.location.href,
      viewport: { width: 1600, height: 900 },
    },
    client,
  );
  const click = (selector = '#submit') =>
    f.service.command(opened.sessionId, client, 'click', {
      selector,
      method: 'dom',
    });
  try {
    assert.deepEqual((f.commands[0].args as { viewport: unknown }).viewport, {
      width: 1600,
      height: 900,
    });
    assert.deepEqual(await click(), { clicked: true });
    disabled = true;
    assert.deepEqual(await click(), { clicked: false, reason: 'disabled' });
    disabled = false;
    hidden = true;
    assert.deepEqual(await click(), { clicked: false, reason: 'hidden' });
    assert.deepEqual(await click('missing'), {
      clicked: false,
      reason: 'not_found',
    });
    assert.equal(clicked, 1);
    await assert.rejects(
      f.service.command(opened.sessionId, client, 'evaluate', {
        frameUrlIncludes: 'example.org',
        expression: 'document.cookie',
      }),
      (error: unknown) =>
        error instanceof CollectionError &&
        error.code === 'TASK_RESOURCE_DENIED',
    );
  } finally {
    await f.service.closeClient(client);
  }
});

test('repair browser operations share the job signal and cleanup still works after cancellation', async () => {
  const f = fixture();
  const controller = new AbortController();
  const opened = await f.service.open(
    { url: 'https://example.com/' },
    'repair:fixture',
    controller.signal,
  );
  await f.service.command(
    opened.sessionId,
    'repair:fixture',
    'snapshot',
    {},
    controller.signal,
  );
  assert.ok(f.signals.every((signal) => !signal?.aborted));
  const calls = f.commands.length;
  controller.abort();
  assert.ok(f.signals.every((signal) => signal?.aborted));
  await assert.rejects(
    f.service.command(
      opened.sessionId,
      'repair:fixture',
      'navigate',
      {
        url: 'https://example.com/next',
      },
      controller.signal,
    ),
  );
  assert.equal(f.commands.length, calls);
  await f.service.close(opened.sessionId, 'repair:fixture');
  assert.equal(f.closed(), 1);
});

test('finishing or cancelling the opening request does not cancel a published client-owned browser session', async () => {
  const f = fixture();
  const request = new AbortController();
  const opened = await f.service.open(
    { url: 'https://example.com/' },
    'owner',
    request.signal,
  );
  request.abort();
  try {
    await f.service.command(
      opened.sessionId,
      'owner',
      'snapshot',
      {},
      new AbortController().signal,
    );
    assert.equal(f.closed(), 0);
  } finally {
    await f.service.shutdown();
  }
});

test('research browser exposes SDK failure codes and closes failed opens', async () => {
  const f = fixture();
  f.setFailure('BROWSER_UNAVAILABLE');
  await assert.rejects(
    f.service.open({ url: 'https://example.com/' }, 'owner'),
    (e: unknown) =>
      e instanceof CollectionError && e.code === 'BROWSER_UNAVAILABLE',
  );
  assert.equal(f.closed(), 1);
});

test('research browser releases command lock after a classified SDK failure', async () => {
  const f = fixture();
  const opened = await f.service.open({ url: 'https://example.com/' }, 'owner');
  try {
    f.setFailure('BROWSER_TIMEOUT');
    await assert.rejects(
      f.service.command(opened.sessionId, 'owner', 'click', { selector: 'a' }),
      (e: unknown) =>
        e instanceof CollectionError && e.code === 'BROWSER_TIMEOUT',
    );
    f.setFailure();
    await f.service.command(opened.sessionId, 'owner', 'click', {
      selector: 'a',
    });
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
});


test('browser snapshot pagination and control labels preserve complete source characters', async () => {
  const answer = 'x'.repeat(19999) + '😀END';
  const button = {
    innerText: 'b'.repeat(119) + '😀',
    getAttribute: () => null,
    getClientRects: () => [{}],
    matches: () => false,
  };
  const anchor = {
    textContent: 'a'.repeat(119) + '😀',
    getAttribute: () => '/next',
  };
  const page = {
    location: { href: 'https://example.com/' },
    URL,
    document: {
      title: 'Fixture',
      body: { innerText: answer, querySelectorAll: () => [button] },
      querySelectorAll: () => [anchor],
    },
  };
  const f = fixture((expression) =>
    JSON.parse(JSON.stringify(runInNewContext(expression, page))),
  );
  const opened = await f.service.open({ url: page.location.href }, 'owner');
  try {
    const first = (await f.service.command(
      opened.sessionId,
      'owner',
      'snapshot',
      { limit: 20000 },
    )) as {
      text: string;
      nextOffset: number;
      buttons: { label: string }[];
      links: { text: string }[];
    };
    assert.equal(first.text.isWellFormed(), true);
    assert.equal(first.nextOffset, 19999);
    assert.equal(first.buttons[0]?.label, 'b'.repeat(119));
    assert.equal(first.links[0]?.text, 'a'.repeat(119));
    const second = (await f.service.command(
      opened.sessionId,
      'owner',
      'snapshot',
      { offset: first.nextOffset, limit: 20000 },
    )) as { text: string; nextOffset: number | null };
    assert.equal(second.text.isWellFormed(), true);
    assert.equal(second.nextOffset, null);
    assert.equal(first.text + second.text, answer);
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
});

test('a browser snapshot rejects a text offset inside a source character', async () => {
  const page = {
    location: { href: 'https://example.com/' },
    document: {
      title: 'Fixture',
      body: { innerText: 'a😀b' },
      querySelectorAll: () => [],
    },
  };
  const f = fixture((expression) =>
    JSON.parse(JSON.stringify(runInNewContext(expression, page))),
  );
  const opened = await f.service.open({ url: page.location.href }, 'owner');
  try {
    await assert.rejects(
      f.service.command(opened.sessionId, 'owner', 'snapshot', {
        offset: 2,
        limit: 10,
      }),
      { code: 'INVALID_ARGUMENT' },
    );
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
});

test('a browser snapshot cannot stall a Unicode page with an undersized range budget', async () => {
  const page = {
    location: { href: 'https://example.com/' },
    document: {
      title: 'Fixture',
      body: { innerText: '😀next' },
      querySelectorAll: () => [],
    },
  };
  const f = fixture((expression) =>
    JSON.parse(JSON.stringify(runInNewContext(expression, page))),
  );
  const opened = await f.service.open({ url: page.location.href }, 'owner');
  try {
    await assert.rejects(
      f.service.command(opened.sessionId, 'owner', 'snapshot', {
        offset: 0,
        limit: 1,
      }),
      { code: 'INVALID_ARGUMENT' },
    );
  } finally {
    await f.service.close(opened.sessionId, 'owner');
  }
});
