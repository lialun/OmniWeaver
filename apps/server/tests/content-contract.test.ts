import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemSchema } from '@omniweaver/collector-sdk/contracts';
import { setup } from './helpers.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const code = `import type { CollectedItem } from '@omniweaver/collector-sdk'; export default async (): Promise<CollectedItem[]> => [{ externalId: '1', contentKind: 'message', author: 'A', contentHtml: '<p>Hello <strong>world</strong></p>', message: {senderId:'sender-1',replyTo:{externalId:'0',content:'Earlier'}}, attachments:[{assetId:'${'a'.repeat(64)}',name:'report.pdf',contentType:'application/pdf',bytes:25}] }];`;

test('existing source preview retains account binding and presentation metadata', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const snapshot = {
    name: 'Chat',
    description: 'Shared source',
    contentKind: 'message',
    dependencies: {},
    report: undefined,
    url: 'https://example.com/chat',
    type: 'custom',
    code,
    config: { window: 24 },
    auth: { driverKey: 'fixture', connectionId: 'account-1' },
    useProxy: false,
    browserProvider: 'chrome',
    enabled: true,
    intervalSeconds: 600,
  };
  let called = false;
  const tools = createPlatformTools({
    sources: {
      get: async (sourceId: string, includeCode: boolean) => {
        assert.equal(sourceId, id);
        assert.equal(includeCode, true);
        return snapshot;
      },
      preview: async (input: unknown, _trial: unknown, sourceId: string) => {
        called = true;
        assert.deepEqual(input, { ...snapshot, config: { window: 12 } });
        assert.equal(sourceId, id);
        return { items: [], logs: [] };
      },
    },
  } as unknown as PlatformServices);
  await tools.invoke('sources_preview', {
    id,
    overrides: { config: { window: 12 } },
  });
  assert.equal(called, true);
});
test('common content forms validate pure rich content, attachments and deletion without an article title', () => {
  for (const item of [
    { externalId: '1', contentHtml: '<p>Rich only</p>' },
    { externalId: '2', contentKind: 'message', message: { deleted: true } },
    { externalId: '3', attachments: [{ assetId: 'a'.repeat(64) }] },
    { externalId: '4', contentKind: 'record', extra: { price: 42 } },
  ])
    assert.ok(itemSchema.safeParse(item).success);
  for (const item of [
    { externalId: '1', contentKind: 'provider-chat', content: 'text' },
    { externalId: '2', attachments: [{ assetId: '../../secret' }] },
    {
      externalId: '3',
      message: { avatarAssetId: 'https://example.com/a' },
      content: 'x',
    },
    {
      externalId: '4',
      message: { replyTo: { content: 'x'.repeat(10001) } },
      content: 'x',
    },
  ])
    assert.equal(itemSchema.safeParse(item).success, false);
});
test('dynamic message contract persists, hashes revisions and round-trips through collector history', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({
      name: 'Chat',
      url: 'https://example.com/chat',
      type: 'custom',
      contentKind: 'message',
      code,
    });
    assert.equal(
      (await app.store.getSource(source.id))?.contentKind,
      'message',
    );
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const first = (await app.store.listItems(source.id, 10, 0))[0];
    assert.equal(first.contentKind, 'message');
    assert.equal(first.message?.senderId, 'sender-1');
    assert.equal(first.attachments?.[0].name, 'report.pdf');
    const history = await app.store.lookupHistory(source.id, ['1']);
    assert.deepEqual(history[0].message, first.message);
    assert.deepEqual(history[0].attachments, first.attachments);
    await app.engine.saveSource(
      {
        name: source.name,
        url: source.url,
        type: source.type,
        contentKind: source.contentKind,
        code: code.replace('sender-1', 'sender-2'),
      },
      source.id,
    );
    assert.equal((await app.engine.runSource(source.id)).status, 'succeeded');
    const second = (await app.store.listItems(source.id, 10, 0))[0];
    assert.equal(second.id, first.id);
    assert.notEqual(second.contentHash, first.contentHash);
    assert.equal(second.message?.senderId, 'sender-2');
    const run = await app.store.startRun(source);
    await app.store.complete(run.id, source.id, [
      { externalId: '1', content: 'Plain replacement' },
    ]);
    const third = (await app.store.listItems(source.id, 10, 0))[0];
    assert.equal(third.message, undefined);
    assert.equal(third.attachments, undefined);
    assert.equal(third.contentKind, undefined);
    assert.equal(
      (await app.store.getSource(source.id))?.contentKind,
      'message',
    );
  } finally {
    await app.db.close();
  }
});
