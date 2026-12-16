import { test, afterEach } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { startScheduler } from '@omniweaver/collector-engine';
import type { CollectionRun } from '@omniweaver/collector-engine';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import { setup } from './helpers.ts';
import { createSourceService } from '../src/source/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createHttpBroker } from '@omniweaver/collector-sdk/host';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';
import { createSiteIcons as createPersistentIcons } from '../src/site/icon.ts';

const directories = new Set<string>();
function createIconCollector(
  requestFor: Parameters<typeof createPersistentIcons>[0],
  directory = mkdtempSync(join(tmpdir(), 'omniweaver-icons-')),
) {
  directories.add(directory);
  return createPersistentIcons(requestFor, directory).collect;
}
afterEach(async () => {
  await Promise.all(
    [...directories].map((path) => rm(path, { recursive: true, force: true })),
  );
  directories.clear();
});

const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const source = { url: 'https://example.com/feed', useProxy: false };
const response = (url: string, body: string | Buffer, type = 'text/html') => ({
  url,
  status: 200,
  headers: { 'content-type': type },
  setCookies: [],
  body: Buffer.from(body),
});

test('discovers relative icons from homepage and base URL, coalesces and caches requests', async () => {
  const calls: string[] = [];
  const request: HttpRequester = async (url) => {
    calls.push(url);
    if (url.endsWith('/feed'))
      return response(url, '<rss/>', 'application/rss+xml');
    if (url === 'https://example.com/')
      return response(
        url,
        '<base href="/static/"><link rel="shortcut ICON" href="brand.png">',
      );
    assert.equal(url, 'https://example.com/static/brand.png');
    return response(url, png, 'application/octet-stream');
  };
  const resolve = createIconCollector(async (proxy) => {
    assert.equal(proxy, false);
    return request;
  });
  const [a, b] = await Promise.all([resolve(source), resolve(source)]);
  assert.equal(a, b);
  assert.equal(a?.contentType, 'image/png');
  assert.deepEqual(a?.body, png);
  await resolve(source);
  assert.equal(calls.length, 3);
});

test('rejects HTML and SVG posing as icons, then tries conventional favicon', async () => {
  const calls: string[] = [];
  const resolve = createIconCollector(async () => async (url) => {
    calls.push(url);
    if (url === source.url)
      return response(
        url,
        '<link rel="icon" href="/bad"><link rel="apple-touch-icon" href="/active.svg">',
      );
    if (url.endsWith('/bad'))
      return response(url, '<html>login</html>', 'image/png');
    if (url.endsWith('/active.svg'))
      return response(url, '<svg><script/></svg>', 'image/svg+xml');
    return response(
      url,
      Buffer.from('000001000100', 'hex'),
      'application/octet-stream',
    );
  });
  assert.equal((await resolve(source))?.contentType, 'image/x-icon');
  assert.equal(calls.at(-1), 'https://example.com/favicon.ico');
});

test('misses are cached for a day even when the proxy flag changes', async () => {
  let calls = 0;
  const resolve = createIconCollector(async (proxy) => {
    calls++;
    if (proxy) throw new Error('PROXY_NOT_CONFIGURED');
    return async () => {
      throw new Error('HTTP_TIMEOUT');
    };
  });
  assert.equal(await resolve(source), undefined);
  assert.equal(await resolve(source), undefined);
  assert.equal(calls, 1);
  assert.equal(await resolve({ ...source, useProxy: true }), undefined);
  assert.equal(calls, 1);
});

test('declared private icons and redirects stay behind the HTTP broker network policy', async () => {
  const hosts: string[] = [];
  const request = createHttpBroker(
    {},
    {
      resolve: async (hostname) => [
        {
          address:
            hostname === 'private.example' ? '127.0.0.1' : '93.184.216.34',
          family: 4,
        },
      ],
      transport: async (url) => {
        hosts.push(url.hostname);
        if (url.pathname.endsWith('favicon.ico'))
          return {
            status: 302,
            headers: { location: 'http://private.example/secret' },
            body: '',
          };
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<link rel="icon" href="http://private.example/icon">',
        };
      },
    },
  );
  const resolve = createIconCollector(async () => request);
  assert.equal(await resolve(source), undefined);
  assert.ok(hosts.length > 0);
  assert.ok(hosts.every((host) => host === 'example.com'));
});

test('additional sources wait for a slot and all receive icons', async () => {
  let active = 0;
  let peak = 0;
  const resolve = createIconCollector(async () => {
    active++;
    peak = Math.max(peak, active);
    return async (url) => {
      await new Promise((done) => setTimeout(done, 5));
      if (url.endsWith('/favicon.ico')) {
        active--;
        return response(url, png, 'image/png');
      }
      return response(url, '<html/>');
    };
  });
  const icons = await Promise.all(
    Array.from({ length: 7 }, (_, i) =>
      resolve({ ...source, url: `https://example${i}.com/` }),
    ),
  );
  assert.equal(peak, 4);
  assert.ok(icons.every((icon) => icon?.contentType === 'image/png'));
});

test('blog.jim-nielsen.com: a feed and homepage without icon declarations fall back to root favicon', async () => {
  const calls: string[] = [];
  const resolve = createIconCollector(async () => async (url) => {
    calls.push(url);
    if (url.endsWith('/feed.xml'))
      return response(
        url,
        '<?xml version="1.0"?><rss><channel><title>Jim’s Blog</title></channel></rss>',
        'application/xml',
      );
    if (url.endsWith('/favicon.ico'))
      return response(
        url,
        Buffer.from('0000010004001010', 'hex'),
        'image/vnd.microsoft.icon',
      );
    return response(
      url,
      '<!doctype html><html><head><title>Jim’s Blog</title></head></html>',
    );
  });
  assert.equal(
    (await resolve({ ...source, url: 'https://blog.jim-nielsen.com/feed.xml' }))
      ?.contentType,
    'image/x-icon',
  );
  assert.equal(calls.at(-1), 'https://blog.jim-nielsen.com/favicon.ico');
});

test('manifest icons resolve against the final manifest URL after redirects', async () => {
  const resolve = createIconCollector(async () => async (url) => {
    if (url.endsWith('/feed'))
      return response(url, '<link rel="manifest" href="/app.webmanifest">');
    if (url.endsWith('/app.webmanifest'))
      return response(
        'https://cdn.example.com/app/manifest.json',
        JSON.stringify({ icons: [{ src: 'icons/logo.png' }] }),
        'application/manifest+json',
      );
    if (url === 'https://cdn.example.com/app/icons/logo.png')
      return response(url, png, 'image/png');
    return response(url, '<html/>');
  });
  assert.equal((await resolve(source))?.contentType, 'image/png');
});

test('feed logos and declared alternate websites are used without article thumbnails', async () => {
  const resolve = createIconCollector(async () => async (url) => {
    if (url === source.url)
      return response(
        url,
        '<feed><link rel="alternate" href="https://blog.example.com/home" type="text/html"/><entry><logo>https://example.com/article.png</logo></entry></feed>',
        'application/atom+xml',
      );
    if (url === 'https://blog.example.com/home')
      return response(
        url,
        '<link rel="apple-touch-icon-precomposed" href="/touch.png">',
      );
    assert.equal(url, 'https://blog.example.com/touch.png');
    return response(url, png, 'image/png');
  });
  assert.equal((await resolve(source))?.contentType, 'image/png');
  const rss = createIconCollector(async () => async (url) => {
    if (url === source.url)
      return response(
        url,
        '<rss><channel><image><url>/channel.png</url></image><item><image><url>/article.png</url></image></item></channel></rss>',
        'application/rss+xml',
      );
    assert.equal(url, 'https://example.com/channel.png');
    return response(url, png, 'image/png');
  });
  assert.equal((await rss(source))?.contentType, 'image/png');
});

test('static SVG and inline data icons are supported; script SVG remains rejected', async () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="red" d="M0 0h16v16H0z"/></svg>';
  const resolve = createIconCollector(async () => async (url) => {
    if (url === source.url)
      return response(
        url,
        `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(svg)}">`,
      );
    throw new Error('No network image should be needed');
  });
  const icon = await resolve(source);
  assert.equal(icon?.contentType, 'image/svg+xml');
  assert.equal(icon?.body.toString(), svg);
});

test('a temporarily unavailable icon is retried on demand after one day', async (t) => {
  let online = false;
  let requests = 0;
  const resolve = createIconCollector(async () => async (url) => {
    requests++;
    if (online && url.endsWith('/favicon.ico'))
      return response(url, png, 'image/png');
    return { ...response(url, ''), status: 404 };
  });
  assert.equal(await resolve(source), undefined);
  const previous = requests;
  online = true;
  assert.equal(await resolve(source), undefined);
  assert.equal(requests, previous);
  const initial = Date.now();
  let clock = initial + 23 * 3600_000;
  t.mock.method(Date, 'now', () => clock);
  assert.equal(await resolve(source), undefined);
  assert.equal(requests, previous);
  clock = initial + 86400_001;
  assert.equal((await resolve(source))?.contentType, 'image/png');
});

test('a failed page and malformed manifest do not block conventional PNG fallback', async () => {
  const resolve = createIconCollector(async () => async (url) => {
    if (url === source.url) throw new Error('HTTP_TIMEOUT');
    if (url === 'https://example.com/')
      return response(url, '<link rel="manifest" href="/bad.json">');
    if (url.endsWith('/bad.json')) return response(url, 'not JSON');
    if (url.endsWith('/favicon.png')) return response(url, png, 'image/png');
    return { ...response(url, ''), status: 404 };
  });
  assert.equal((await resolve(source))?.contentType, 'image/png');
});

test('downloaded icons persist and never refetch after time, proxy changes or restart', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'omniweaver-icons-'));
  let requests = 0;
  const resolver = createIconCollector(
    async () => async (url) => {
      requests++;
      return url.endsWith('/favicon.ico')
        ? response(url, png, 'image/png')
        : response(url, '<html/>');
    },
    directory,
  );
  const icon = await resolver(source);
  assert.deepEqual(icon?.body, png);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.icon$/);
  assert.deepEqual(await readFile(join(directory, files[0])), png);
  const previous = requests;
  const later = Date.now() + 365 * 86400_000;
  t.mock.method(Date, 'now', () => later);
  assert.deepEqual((await resolver({ ...source, useProxy: true }))?.body, png);
  assert.equal(requests, previous);
  let factories = 0;
  const restarted = createIconCollector(async () => {
    factories++;
    throw new Error('Network unavailable');
  }, directory);
  assert.deepEqual((await restarted(source))?.body, png);
  assert.equal(factories, 0);
  // A genuinely different source URL gets its own discovery attempt.
  assert.equal(
    await restarted({ ...source, url: 'https://other.example/feed' }),
    undefined,
  );
  assert.equal(factories, 1);
});

test('missing icons create no files and can retry after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniweaver-icons-'));
  const missing = createIconCollector(
    async () => async (url) => ({ ...response(url, ''), status: 404 }),
    directory,
  );
  assert.equal(await missing(source), undefined);
  assert.deepEqual(await readdir(directory), []);
  const restarted = createIconCollector(
    async () => async (url) =>
      url.endsWith('/favicon.ico')
        ? response(url, png, 'image/png')
        : response(url, '<html/>'),
    directory,
  );
  assert.deepEqual((await restarted(source))?.body, png);
});

test('display only reads local files; manual and scheduled runs acquire missing icons after the daily wait', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const directory = mkdtempSync(join(tmpdir(), 'omniweaver-icons-'));
  directories.add(directory);
  let requests = 0;
  let online = false;
  const icons = createPersistentIcons(
    async () => async (url) => {
      requests++;
      if (online && url.endsWith('/favicon.ico'))
        return response(url, png, 'image/png');
      return { ...response(url, ''), status: 404 };
    },
    directory,
  );
  const service = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
    collectIcon: icons.collect,
  });
  const saved = await service.create({
    name: 'Icon fixture',
    url: source.url,
    type: 'rss',
    code: rssTemplate,
    enabled: true,
  });
  assert.equal(await icons.get(saved), undefined);
  assert.equal(requests, 0); // Neither creation/preview nor display triggers discovery.
  assert.equal((await service.run(saved.id)).status, 'succeeded');
  assert.ok(requests > 0);
  const previous = requests;
  const initial = Date.now();
  let clock = initial + 23 * 3600_000;
  t.mock.method(Date, 'now', () => clock);
  online = true;
  assert.equal((await service.run(saved.id)).status, 'succeeded');
  assert.equal(requests, previous);
  clock = initial + 86400_001;
  assert.equal(await icons.get(saved), undefined);
  assert.equal(requests, previous); // Even after the wait, display remains local-only.
  await app.db.query(
    "UPDATE sources SET next_run_at=clock_timestamp()-interval '1 minute',last_poll_started_at=clock_timestamp()-interval '1 day' WHERE id=$1",
    [saved.id],
  );
  let resolveFinished!: (run: CollectionRun) => void;
  let rejectFinished!: (error: unknown) => void;
  const finished = new Promise<CollectionRun>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });
  const scheduler = startScheduler(app.engine, {
    pollMs: 10,
    runSource: async (id, signal) => {
      const run = await service.run(id, signal);
      resolveFinished(run);
      return run;
    },
    onError: rejectFinished,
  });
  try {
    assert.equal((await finished).status, 'succeeded');
    assert.deepEqual((await icons.get(saved))?.body, png);
    const after = requests;
    assert.equal((await service.run(saved.id)).status, 'succeeded');
    assert.equal(requests, after); // Successful icons stay local on subsequent runs.
    const failingStore = createSourceService({
      engine: app.engine,
      locks: createLockManager(),
      collectIcon: async () => {
        throw new Error('Disk unavailable');
      },
    });
    assert.equal((await failingStore.run(saved.id)).status, 'succeeded');
  } finally {
    await scheduler.stop();
  }
});

test('icon shutdown drains active discovery and prevents queued sources from starting',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ow-icon-lifecycle-'));directories.add(directory);
  const ready=Promise.withResolvers<void>();const release=Promise.withResolvers<void>();let requests=0;
  const icons=createPersistentIcons(async()=>async(_url,_options,signal)=>{
    if(++requests===4)ready.resolve();
    return new Promise<never>((_resolve,reject)=>{
      const abort=()=>reject(Error('Fixture icon stopped'));
      signal?.addEventListener('abort',abort,{once:true});
      if(signal?.aborted)abort();
      release.promise.then(abort);
    });
  },directory) as ReturnType<typeof createPersistentIcons>&{close?:()=>Promise<void>};
  const pending=Array.from({length:6},(_,index)=>icons.collect({url:`https://fixture-${index}.example/feed`,useProxy:false}));
  try{
    await ready.promise;
    await icons.close?.();
    const stopped=await Promise.race([Promise.all(pending).then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),300))]);
    assert.equal(stopped,true,'four active icons and two waiting callers must settle at shutdown');
    assert.equal(requests,4,'waiting sources must not start another discovery');
    assert.equal(await icons.collect({url:'https://late.example/feed',useProxy:false}),undefined);
    assert.equal(requests,4);
  }finally{release.resolve();await Promise.allSettled(pending);await icons.close?.();}
});

test('scheduled icons release the collection slot, coalesce waiting URLs and close with the service', async (t) => {
  const app = await setup();
  const directory = mkdtempSync(join(tmpdir(), 'ow-icon-enrich-'));
  directories.add(directory);
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const all = Promise.withResolvers<void>();
  let active = 0,
    peak = 0;
  const seen = new Set<string>();
  const icons = createPersistentIcons(
    async () => async (url) => {
      if (url.endsWith('/icon.png')) return response(url, png, 'image/png');
      seen.add(url);
      active++;
      peak = Math.max(peak, active);
      if (active === 4) started.resolve();
      if (seen.size === 6) all.resolve();
      try {
        await release.promise;
        return response(url, '<link rel="icon" href="/icon.png">', 'text/html');
      } finally {
        active--;
      }
    },
    directory,
  );
  t.after(async () => {
    release.resolve();
    await icons.close();
    await app.db.close();
  });
  const service = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
    maxConcurrentRuns: 1,
    collectIcon: icons.schedule,
  });
  const saved = await service.create({
    name: 'icon',
    url: source.url,
    type: 'rss',
    code: rssTemplate,
    enabled: false,
  });
  for (let i = 0; i < 4; i++)
    icons.schedule({ url: 'https://example.com/entry' + i, useProxy: false });
  await started.promise;
  assert.equal((await service.run(saved.id)).status, 'succeeded');
  assert.equal((await service.run(saved.id)).status, 'succeeded');
  for (let i = 0; i < 10; i++)
    icons.schedule({ url: 'https://example.com/next', useProxy: false });
  assert.equal(active, 4);
  release.resolve();
  await all.promise;
  await icons.close();
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.equal(seen.size, 6);
});
