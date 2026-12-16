import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import { setup } from './helpers.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';

test('HTTP shutdown aborts a stream and waits for its durable terminal work', {timeout:10000}, async () => {
  const app = await setup();
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = new AbortController();
  let persisted = false;
  const token = 'fixture-only-token-not-for-production';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    dependencies: {
      agent: {
        stream: async (_input, response, signal) => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(': fixture\n\n');
          signal.addEventListener('abort', () => aborted.resolve(), {
            once: true,
          });
          entered.resolve();
          await aborted.promise;
          await release.promise;
          persisted = true;
          response.end();
        },
      },
    } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let stopping: Promise<void> | undefined;
  try {
    await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent/chat/stream`, {method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:'{}',signal:client.signal});
    await entered.promise;
    let stopped = false;
    const upgraded = server as typeof server & {shutdown?:()=>Promise<void>};
    stopping = (upgraded.shutdown ? upgraded.shutdown() : new Promise<void>(resolve => server.close(() => resolve()))).then(() => { stopped = true; });
    const observed = await Promise.race([aborted.promise.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 250))]);
    assert.equal(observed, true, 'closing the listener alone does not cancel active requests');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(stopped, false, 'socket closure cannot stand in for persisted terminal evidence');
    release.resolve();
    await stopping;
    assert.equal(persisted, true);
  } finally {
    client.abort(); release.resolve();
    server.closeAllConnections(); await stopping;
    await new Promise<void>(resolve => server.close(() => resolve())); await app.db.close();
  }
});

test('API authenticates, creates/previews/runs a source, lists data and rejects invalid edits', async () => {
  const app = await setup();
  const token = 'test-only-token-not-for-real-deployment';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    secretStore: app.secretStore,
    settingsStore: app.settingsStore,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let revision: string | undefined;
  const request = (path: string, method = 'GET', value?: unknown) =>
    fetch(origin + path, {
      method,
      headers: {
        ...(revision && ['DELETE','PUT'].includes(method) && /^\/api\/sources\/[^/]+$/.test(path) ? {'if-match':JSON.stringify(revision)} : {}),
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  try {
    assert.equal((await fetch(origin + '/health')).status, 200);
    assert.equal((await fetch(origin + '/api/sources')).status, 401);
    assert.equal((await fetch(origin + '/api/overview')).status, 401);
    assert.equal((await request('/api/templates/rss')).status, 200);
    assert.equal((await fetch(origin + '/api/collector/contract')).status, 401);
    const contract = await (await request('/api/collector/contract')).json();
    assert.ok(contract.declarations.includes('readonly sourceUrl: string'));
    assert.ok(contract.sourceSchema.properties.url);
    assert.ok(contract.sourceSchema.required.includes('type'));
    assert.ok(contract.capabilities.includes('history.recent'));
    const input = {
      url: 'https://example.com/feed',
      name: 'API feed',
      type: 'rss',
      code: rssTemplate,
      config: { url: 'https://example.com/feed' },
    };
    assert.equal(
      (await request('/api/sources/preview', 'POST', { ...input, url: '' }))
        .status,
      400,
    );
    const preview = await request('/api/sources/preview', 'POST', input);
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).items.length, 2);
    const created = await request('/api/sources', 'POST', input);
    assert.equal(created.status, 201);
    const source = await created.json();
    assert.equal(source.url, input.url);
    assert.equal(source.browserProvider, null);
    assert.equal(source.scheduleGroup, 'example.com');
    const sourcePath = `/api/sources/${source.id}`;
    assert.equal((await request(sourcePath,'DELETE')).status,428);
    revision=source.updatedAt;
    const chrome = await request(sourcePath, 'PUT', {
      browserProvider: 'chrome',
    });
    const first=await chrome.json();
    assert.equal(first.browserProvider,'chrome');
    assert.equal((await request(sourcePath,'DELETE')).status,409);
    revision=first.updatedAt;
    assert.equal(
      (await request(sourcePath, 'PUT', { browserProvider: 'edge' })).status,
      400,
    );
    const updated = await request(sourcePath, 'PUT', { name: 'Renamed feed' });
    const renamed=await updated.json();
    revision=renamed.updatedAt;
    assert.equal(renamed.browserProvider,'chrome');
    const ran = await request(`/api/sources/${source.id}/run`, 'POST');
    assert.equal((await ran.json()).status, 'succeeded');
    const overview = await (await request('/api/overview')).json();
    assert.equal(overview.sources.length, 1);
    assert.equal(overview.sources[0].itemCount, 2);
    assert.equal(overview.sources[0].recentItemCount, 2);
    assert.equal(overview.sources[0].lastRun.status, 'succeeded');
    assert.equal(overview.sources[0].running, false);
    assert.equal(overview.sources[0].browserProvider, 'chrome');
    assert.equal('code' in overview.sources[0], false);
    const collected = await (
      await request(`/api/sources/${source.id}/items`)
    ).json();
    const mediaPath = `/api/items/${collected[0].id}/media`;
    assert.equal((await fetch(origin + mediaPath)).status, 401);
    const media = await request(mediaPath);
    assert.equal(media.status, 200);
    assert.deepEqual(await media.json(), {
      itemId: collected[0].id,
      contentHash: collected[0].contentHash,
      imageAssetIds: [],
      avatarAssetId: null,
    });
    assert.equal(
      (await request('/api/items/22222222-2222-4222-8222-222222222222/media'))
        .status,
      404,
    );
    const historyCode = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
      export default async function(ctx: CollectorContext): Promise<CollectedItem[]> {
        const recent = await ctx.history.recent({limit:1});
        await ctx.log(JSON.stringify({count:recent.length, keys:recent[0] ? Object.keys(recent[0]) : []}));
        return [];
      }`;
    const previewBefore = await request(`/api/sources/${source.id}/runs`);
    const runsBefore = await previewBefore.json();
    const scoped = await request(`/api/sources/${source.id}/preview`, 'POST', {
      ...input,
      code: historyCode,
    });
    assert.equal(scoped.status, 200);
    const historyResult = await scoped.json();
    const historyLog = JSON.parse(
      historyResult.logs.find((line: string) => line.startsWith('{')),
    );
    assert.equal(historyLog.count, 1);
    assert.equal(historyLog.keys.includes('sourceId'), false);
    assert.equal(
      JSON.parse(
        (
          await (
            await request('/api/sources/preview', 'POST', {
              ...input,
              code: historyCode,
            })
          ).json()
        ).logs.find((line: string) => line.startsWith('{')),
      ).count,
      0,
    );
    assert.deepEqual(
      await (await request(`/api/sources/${source.id}/runs`)).json(),
      runsBefore,
    );
    const cleared = await request(sourcePath, 'PUT', { browserProvider: null });
    const reset=await cleared.json();
    revision=reset.updatedAt;
    assert.equal(reset.browserProvider,null);
    assert.equal(
      (await (await request(`/api/sources/${source.id}/items`)).json()).length,
      2,
    );
    assert.equal(
      (await (await request(`/api/sources/${source.id}/runs`)).json()).length,
      1,
    );
    assert.deepEqual(
      await (await request(`/api/sources/${source.id}/runs?limit=1&offset=1`)).json(),
      [],
    );
    assert.equal(
      (await request(`/api/sources/${source.id}/runs?offset=-1`)).status,
      400,
    );
    assert.equal(
      (await request(`/api/sources/${source.id}/items?limit=-1`)).status,
      400,
    );
    const bad = await request(`/api/sources/${source.id}`, 'PUT', {
      ...input,
      code: 'export default async function() { return 123; }',
    });
    assert.equal(bad.status, 400);
    assert.equal(
      (await (await request(`/api/sources/${source.id}`)).json()).code,
      rssTemplate,
    );
    assert.equal(
      (
        await request('/api/sources', 'POST', {
          ...input,
          workflowId: 'forbidden',
        })
      ).status,
      400,
    );
    assert.deepEqual(await (await request('/api/settings')).json(), {
      privateNetworkAllowlist: [],
      language: 'zh',
      languageExplicit: false,
      articleTranslation: { enabled: false, taskId: null },
      proxy: {
        configured: false,
        url: null,
        hasCredentials: false,
        source: null,
      },
    });
    const rules = ['192.168.*.*', '10.0.0.1', 'fd12::/32'];
    const normalized = ['192.168.0.0/16', '10.0.0.1/32', 'fd12::/32'];
    assert.deepEqual(
      await (
        await request('/api/settings/private-network-allowlist', 'PUT', {
          rules,
        })
      ).json(),
      { rules: normalized },
    );
    assert.deepEqual(
      (await (await request('/api/settings')).json()).privateNetworkAllowlist,
      normalized,
    );
    assert.equal(
      (
        await request('/api/settings/private-network-allowlist', 'PUT', {
          rules: ['192.*.1.*'],
        })
      ).status,
      400,
    );
    assert.deepEqual(
      (await (await request('/api/settings')).json()).privateNetworkAllowlist,
      normalized,
      'invalid changes cannot replace the saved policy',
    );
    assert.deepEqual(
      await (
        await request('/api/settings/private-network-allowlist', 'PUT', {
          rules: [],
        })
      ).json(),
      { rules: [] },
    );
    assert.equal(
      (await request('/api/settings/language', 'PUT', { language: 'fr' }))
        .status,
      400,
    );
    assert.deepEqual(
      await (
        await request('/api/settings/language', 'PUT', { language: 'en' })
      ).json(),
      { language: 'en', languageExplicit: true },
    );
    const savedSettings = await (await request('/api/settings')).json();
    assert.equal(savedSettings.language, 'en');
    assert.equal(savedSettings.languageExplicit, true);
    assert.equal(
      (await request('/api/settings/translation', 'PUT', { enabled: true }))
        .status,
      503,
    );
    await app.settingsStore.set('ui_language', null);
    assert.equal(
      (
        await request('/api/settings/proxy', 'PUT', {
          proxyUrl: 'ftp://proxy.example:21',
        })
      ).status,
      400,
    );
    assert.deepEqual(
      await (
        await request('/api/settings/proxy', 'PUT', {
          proxyUrl: 'http://user:pass@127.0.0.1:7890',
        })
      ).json(),
      {
        proxy: {
          configured: true,
          url: 'http://127.0.0.1:7890',
          hasCredentials: true,
          source: 'database',
        },
      },
    );
    assert.equal(
      String(
        (
          await app.db.query(
            "SELECT value FROM app_settings WHERE key='proxy_url'",
          )
        ).rows[0].value,
      ).includes('user:pass'),
      false,
    );
    assert.deepEqual(
      await (
        await request('/api/settings/proxy', 'PUT', { proxyUrl: null })
      ).json(),
      {
        proxy: {
          configured: false,
          url: null,
          hasCredentials: false,
          source: null,
        },
      },
    );
    assert.deepEqual(
      await (await request(`/api/sources/${source.id}/secrets`)).json(),
      { names: [] },
    );
    const savedSecret = await request(
      `/api/sources/${source.id}/secrets`,
      'PUT',
      { values: { github_token: 'host-only-token' } },
    );
    assert.equal(savedSecret.status, 200);
    assert.deepEqual(await savedSecret.json(), { names: ['github_token'] });
    assert.deepEqual(
      await (await request(`/api/sources/${source.id}/secrets`)).json(),
      { names: ['github_token'] },
    );
    const proxied = await request(`/api/sources/${source.id}`, 'PUT', {
      ...input,
      useProxy: true,
    });
    assert.equal(proxied.status, 200);
    assert.equal((await proxied.json()).useProxy, true);
    const detail = await (await request(`/api/sources/${source.id}`)).json();
    assert.equal(detail.useProxy, true);
    assert.equal(JSON.stringify(detail).includes('host-only-token'), false);
    assert.deepEqual(
      await (
        await request(
          `/api/sources/${source.id}/secrets/github_token`,
          'DELETE',
        )
      ).json(),
      { names: [] },
    );
    revision=detail.updatedAt;
    const removed = await request(`/api/sources/${source.id}`, 'DELETE');
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { deleted: true });
    assert.equal((await request(`/api/sources/${source.id}`)).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('conversation history searches literal titles and source names with status and pagination', async () => {
  const app = await setup();
  const token = 'test-only-token-not-for-real-deployment';
  const conversations = createConversationStore(app.db);
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    dependencies: { conversations } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const source = await app.engine.saveSource({
      name: 'Research 100% Feed', type: 'rss', url: 'https://example.com/feed',
      code: rssTemplate, enabled: false, intervalSeconds: 600,
    });
    const older = await conversations.create({ title: 'Old repair', kind: 'auto_repair', sourceId: source.id });
    const latest = await conversations.create({ title: 'Latest repair', kind: 'auto_repair', sourceId: source.id });
    for (const [id, createdAt] of [
      [older.id, '2026-01-01T00:00:00Z'],
      [latest.id, '2026-01-01T00:01:00Z'],
    ]) {
      await app.db.query('UPDATE agent_conversations SET created_at=$2 WHERE id=$1', [id, createdAt]);
    }
    const finished = await conversations.create({ title: 'Finished repair', kind: 'auto_repair', sourceId: source.id });
    const personal = await conversations.create({ title: 'Read 100% Newsletter', kind: 'internal_chat' });
    await conversations.create({ title: 'Read 1000 Newsletter', kind: 'internal_chat' });
    await conversations.finish(older.id, 'failed');
    await conversations.finish(latest.id, 'failed');
    await conversations.finish(finished.id, 'completed');

    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const list = async (params: Record<string, string>) => {
      const res = await fetch(`${origin}/api/agent/conversations?${new URLSearchParams(params)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      return (await res.json()).items.map((item: { id: string }) => item.id);
    };
    const repairs = { kind: 'auto_repair', status: 'failed', q: 'research 100%', limit: '1' };
    assert.deepEqual(await list(repairs), [latest.id]);
    assert.deepEqual(await list({ ...repairs, offset: '1' }), [older.id]);
    assert.deepEqual(await list({ kind: 'internal_chat', q: '  100% newsLETTER  ' }), [personal.id]);
    assert.deepEqual(await list({ kind: 'internal_chat', q: 'research 100%' }), []);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await app.db.close();
  }
});
