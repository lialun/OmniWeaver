import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createCollectorCapabilities } from '@omniweaver/collector-sdk/host';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';

test('persisted collector logs protect injected credential echoes while item content stays faithful', async () => {
  const app = await setup();
  const secret = 'fixture-collected-credential+/=actual';
  const engine = createCollectorEngine({
    store: app.store,
    execute: fixtureExecute,
    capabilities: (_source, helpers) =>
      createCollectorCapabilities({
        sourceUrl: 'https://example.com',
        secrets: async () => secret,
        log: helpers.log,
        onSecret: helpers.protectSecret,
        request: async (url, options) => {
          assert.equal(options.headers?.authorization, secret);
          return {
            url,
            status: 200,
            headers: {},
            setCookies: [],
            body: Buffer.from(secret),
          };
        },
      }),
  });
  try {
    const source = await engine.saveSource({
      name: 'Log boundary fixture',
      type: 'custom',
      url: 'https://example.com',
      code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
export default async (ctx: CollectorContext) => {
  const response = await ctx.http.request({url:'https://example.com/echo',credential:{name:'account',prefix:''}});
  ctx.log(response.text, encodeURIComponent(response.text));
  ctx.log('x'.repeat(3995) + response.text);
  return [{ externalId:'echo', title:'Fixture', content:response.text, extra:{token:42,secret:false} }];
};`,
    });
    const run = await engine.runSource(source.id);
    assert.equal(run.status, 'succeeded');
    assert.ok(run.logs.includes('[redacted] [redacted]'));
    assert.ok(!run.logs.includes(secret));
    assert.ok(!run.logs.includes('x'.repeat(3995) + secret.slice(0, 5)));
    const items = await app.store.listItems(source.id, 10, 0);
    assert.equal(items[0].content, secret);
    assert.deepEqual(items[0].extra, { token: 42, secret: false });
  } finally {
    await app.db.close();
  }
});

test('a guest failure containing the same credential is masked before the error excerpt', async () => {
  const app = await setup();
  const secret = 'fixture-private-failure-value';
  const engine = createCollectorEngine({
    store: app.store,
    execute: fixtureExecute,
    capabilities: (_source, helpers) =>
      createCollectorCapabilities({
        sourceUrl: 'https://example.com',
        secrets: async () => secret,
        log: helpers.log,
        onSecret: helpers.protectSecret,
        request: async (url) => ({
          url,
          status: 200,
          headers: {},
          setCookies: [],
          body: Buffer.from(secret),
        }),
      }),
  });
  try {
    const source = await engine.saveSource({
      name: 'Failure log fixture',
      type: 'custom',
      url: 'https://example.com',
      code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
export default async (ctx:CollectorContext) => {
  const response=await ctx.http.request({url:'https://example.com/echo',credential:{name:'account',prefix:''}});
  return ctx.fail('SOURCE_PARSE_FAILED', 'x'.repeat(155)+response.text);
};`,
    });
    const run = await engine.runSource(source.id);
    assert.equal(run.status, 'failed');
    assert.equal(
      run.error,
      'SOURCE_PARSE_FAILED: ' + 'x'.repeat(155) + '[reda',
    );
    assert.ok(!run.logs.includes(secret));
    assert.ok(!run.error!.includes(secret.slice(0, 5)));
  } finally {
    await app.db.close();
  }
});
