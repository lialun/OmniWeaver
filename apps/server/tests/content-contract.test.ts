import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { itemSchema } from '@omniweaver/collector-sdk/contracts';
import { setup } from './helpers.ts';
import { publicToolError, summaryItem } from '../src/ai/tools/common.ts';
import { CompilationError } from '@omniweaver/runtime';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const code = `import type { CollectedItem } from '@omniweaver/collector-sdk'; export default async (): Promise<CollectedItem[]> => [{ externalId: '1', contentKind: 'message', author: 'A', contentHtml: '<p>Hello <strong>world</strong></p>', message: {senderId:'sender-1',replyTo:{externalId:'0',content:'Earlier'}}, attachments:[{assetId:'${'a'.repeat(64)}',name:'report.pdf',contentType:'application/pdf',bytes:25}] }];`;

test('platform resource pages retain exact text and reject a cursor inside a source character', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({ name: 'Resource Unicode', type: 'custom', url: 'https://fixture.example/', enabled: false, code: 'export default async()=>[];' });
    const original = '😀α😀tail';
    await app.engine.importItems(source.id, [{ externalId: 'resource', content: original }]);
    const item = (await app.store.listItems(source.id, 10, 0))[0];
    const tools = createPlatformTools({ sources: { getItem: (id: string) => app.store.getItem(id) } } as unknown as PlatformServices);
    const uri = `omniweaver://items/${item.id}/body`;
    const pageSchema = z.object({ content: z.string(), version: z.string(), offset: z.number().int(), nextOffset: z.number().int().nullable() });
    const conversations = createConversationStore(app.db);
    const conversation = await conversations.create({ kind: 'internal_chat', title: 'Paged source evidence' });
    let offset: number | null = 0;
    let version: string | undefined;
    const chunks: string[] = [];
    while (offset !== null) {
      const page = pageSchema.parse(await tools.invoke('platform_resources_read', { uri, offset, limit: 2, version }));
      assert.equal(page.offset, offset);
      assert.ok(page.content.isWellFormed());
      await conversations.append(conversation.id, 'tool', page);
      chunks.push(page.content);
      version = page.version;
      offset = page.nextOffset;
    }
    assert.equal(chunks.join(''), original);
    for (const invalidOffset of [1, 4])
      await assert.rejects(tools.invoke('platform_resources_read', { uri, offset: invalidOffset, limit: 2, version }), { code: 'INVALID_ARGUMENT' });
    assert.equal((await conversations.get(conversation.id, 100, 0))?.messages.length, chunks.length);
    assert.equal((await app.store.getItem(item.id))?.content, original);
  } finally { await app.db.close(); }
});

test('bounded item and compiler previews remain valid Unicode in durable tool messages', async () => {
  const app = await setup();
  try {
    const source = await app.engine.saveSource({ name: 'Unicode preview', type: 'custom', url: 'https://fixture.example/', enabled: false, code: 'export default async()=>[];' });
    const original = 'x'.repeat(399) + '😀';
    await app.engine.importItems(source.id, [{ externalId: 'unicode', content: original }]);
    const item = (await app.store.listItems(source.id, 10, 0))[0];
    const preview = summaryItem(item, false);
    assert.ok('contentPreview' in preview);
    assert.equal(preview.contentPreview, 'x'.repeat(399));
    const diagnostic = publicToolError(new CompilationError('x'.repeat(3999) + '😀'));
    assert.equal(diagnostic.message, 'x'.repeat(3999));
    const conversations = createConversationStore(app.db);
    const conversation = await conversations.create({ kind: 'internal_chat', title: 'Unicode tool previews' });
    await conversations.append(conversation.id, 'tool', { preview, diagnostic });
    assert.equal((await conversations.get(conversation.id, 10, 0))?.messages.length, 1);
    assert.equal((await app.store.getItem(item.id))?.content, original);
  } finally { await app.db.close(); }
});

test('an oversized feed field fails preview and collection without committing a valid prefix or silent truncation', async () => {
  const xml = `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Fixture</title><item><guid>valid</guid><title>Valid entry</title></item><item><guid>oversized</guid><content:encoded><![CDATA[${'x'.repeat(500_001)}]]></content:encoded></item></channel></rss>`;
  const app = await setup({ requestText: async () => xml });
  try {
    const input = {
      name: 'Feed fidelity fixture', type: 'rss', enabled: false,
      url: 'https://fixture.example/feed',
      code: `import type {CollectorContext,CollectedItem} from '@omniweaver/collector-sdk';
        export default async function(ctx:CollectorContext):Promise<CollectedItem[]>{return ctx.rss.read(ctx.sourceUrl);}`,
    };
    const source = await app.engine.saveSource(input);
    await assert.rejects(app.engine.preview(input), /RSS_ITEM_LIMIT/);
    const run = await app.engine.runSource(source.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error ?? '', /RSS_ITEM_LIMIT/);
    assert.doesNotMatch(run.error ?? '', /COLLECTION_HOST_FAILED/);
    assert.equal((await app.store.listItems(source.id, 10, 0)).length, 0);
    assert.equal(Number((await app.db.query('SELECT count(*) AS n FROM collection_changes WHERE source_id=$1', [source.id])).rows[0].n), 0);
    const windowed = await app.engine.preview({
      ...input,
      code: input.code.replace('ctx.rss.read(ctx.sourceUrl)', 'ctx.rss.read(ctx.sourceUrl,{limit:1})'),
    });
    assert.equal(windowed.items.length, 1);
    assert.equal(windowed.items[0].externalId, 'valid');
  } finally { await app.db.close(); }
});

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
    scheduleGroup: 'shared quota',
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
