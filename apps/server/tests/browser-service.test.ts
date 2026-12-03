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
    assert.match(
      (read?.args as { expression: string }).expression,
      /text\.slice\(offset, offset \+ limit\)/,
    );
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
  await f.service.command(opened.sessionId, 'repair:fixture', 'snapshot', {});
  assert.ok(f.signals.every((signal) => signal === controller.signal));
  const calls = f.commands.length;
  controller.abort();
  await assert.rejects(
    f.service.command(opened.sessionId, 'repair:fixture', 'navigate', {
      url: 'https://example.com/next',
    }),
  );
  assert.equal(f.commands.length, calls);
  await f.service.close(opened.sessionId, 'repair:fixture');
  assert.equal(f.closed(), 1);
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
