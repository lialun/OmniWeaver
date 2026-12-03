import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';
import { setup, feed } from './helpers.ts';

const input = {
  url: 'https://example.com/feed',
  name: 'Credential test',
  type: 'rss' as const,
  code: rssTemplate,
  config: {},
  enabled: false,
  intervalSeconds: 60,
};

test('source secrets are encrypted at rest and round-trip through the store', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource(input);
    await app.secretStore.set(source.id, {
      github_token: 'super-secret-token',
    });
    assert.deepEqual(await app.secretStore.list(source.id), ['github_token']);
    assert.equal(
      await app.secretStore.get(source.id, 'github_token'),
      'super-secret-token',
    );
    const raw = (
      await app.db.query(
        'SELECT value FROM source_secrets WHERE source_id=$1 AND name=$2',
        [source.id, 'github_token'],
      )
    ).rows[0].value;
    assert.equal(String(raw).includes('super-secret-token'), false);
    assert.match(String(raw), /^v1\./);
    await app.secretStore.remove(source.id, 'github_token');
    assert.equal(
      await app.secretStore.get(source.id, 'github_token'),
      undefined,
    );
  } finally {
    await app.db.close();
  }
});

test('http.request injects a host secret only for the source origin', async () => {
  const seen: Array<Record<string, string> | undefined> = [];
  const request: HttpRequester = async (url, options) => {
    seen.push(options.headers);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      setCookies: [],
      body: Buffer.from(JSON.stringify({ ok: true })),
      url,
    };
  };
  const app = await setup({ request });
  try {
    const source = await app.engine.saveSource({
      ...input,
      url: 'https://api.example.com/feed',
      type: 'custom',
      code: `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
        export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
          const response = await ctx.http.request({
            url: 'https://api.example.com/data',
            credential: { name: 'api_key', header: 'x-api-key', prefix: 'Key ' }
          });
          return [{ externalId: 'one', title: String(response.status) }];
        }`,
    });
    await app.secretStore.set(source.id, { api_key: 'host-only-api-key' });
    const run = await app.engine.runSource(source.id);
    assert.equal(run.status, 'succeeded');
    assert.equal(seen[0]?.['x-api-key'], 'Key host-only-api-key');
    assert.equal(seen[0]?.cookie, undefined);

    const mismatch = await app.engine.saveSource({
      ...input,
      url: 'https://other.example.net/feed',
      type: 'custom',
      code: `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
        export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
          await ctx.http.request({
            url: 'https://api.example.com/data',
            credential: { name: 'api_key' }
          });
          return [];
        }`,
    });
    const failed = await app.engine.runSource(mismatch.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /CREDENTIAL_UNAUTHORIZED_ORIGIN/);
    assert.equal(seen.length, 1);
  } finally {
    await app.db.close();
  }
});

test('collector requests host credential injection without reading the token', async () => {
  let authorization = '';
  const request: HttpRequester = async (url, options) => {
    assert.equal(url, 'https://api.example.com/entries');
    authorization = options.headers?.authorization ?? '';
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      setCookies: [],
      body: Buffer.from(
        JSON.stringify([
          {
            id: 'evt-1',
            title: 'Example entry',
            text: 'Collected text',
          },
        ]),
      ),
      url,
    };
  };
  const app = await setup({
    request,
    requestText: async () => feed(),
  });
  try {
    const source = await app.engine.saveSource({
      ...input,
      url: 'https://api.example.com/entries',
      type: 'custom',
      code: `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
        export default async function (ctx: CollectorContext): Promise<CollectedItem[]> {
          const response = await ctx.http.request({
            url: ctx.sourceUrl,
            credential: { name: 'external_token' },
          });
          const events = JSON.parse(response.text) as Array<{id: string; title: string; text: string}>;
          return events.map((event) => ({
            externalId: 'event:' + String(event.id),
            title: event.title,
            content: event.text,
          }));
        }`,
    });
    await app.secretStore.set(source.id, {
      external_token: 'host-managed-token',
    });
    const run = await app.engine.runSource(source.id);
    assert.equal(run.status, 'succeeded');
    assert.equal(authorization, 'Bearer host-managed-token');
    const items = await app.store.listItems(source.id, 10, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0].externalId, 'event:evt-1');
    assert.equal(items[0].title, 'Example entry');
    assert.equal(items[0].content, 'Collected text');
  } finally {
    await app.db.close();
  }
});
