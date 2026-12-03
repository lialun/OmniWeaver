import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

test('bounded item text reads reconstruct the original, omit unrelated bodies and reject mixed versions', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const content = 'a😀正文'.repeat(25_000);
  let contentHash = 'a'.repeat(64);
  let datePrecision: string | undefined = 'day';
  const tools = createPlatformTools({
    sources: {
      getItem: async (key: string) =>
        key === id
          ? {
              id,
              sourceId: id,
              contentHash,
              title: 'Original',
              content,
              contentHtml: '<p>Different body</p>'.repeat(50_000),
              summary: 'Short summary',
              publishedAt: '2026-11-27T00:00:00.000Z',
              extra: { unrelated: 'not requested', datePrecision },
              attachments: [],
              translation: { content: 'Do not substitute a translation' },
            }
          : undefined,
    },
  } as unknown as PlatformServices);
  let offset: number | null = 0;
  let reconstructed = '';
  while (offset !== null) {
    const result = (await tools.invoke('items_read_text', {
      id,
      offset,
      limit: 31_999,
      contentHash,
    })) as {
      text: string;
      totalChars: number;
      nextOffset: number | null;
      item: Record<string, unknown>;
    };
    assert.equal(result.totalChars, content.length);
    assert.ok(result.text.length <= 31_999);
    assert.doesNotMatch(result.text, /[\uD800-\uDBFF]$/u);
    assert.equal(result.item.contentHtml, undefined);
    assert.equal(result.item.extra, undefined);
    assert.equal(result.item.translation, undefined);
    assert.equal(result.item.publishedAtPrecision, 'day');
    assert.equal(result.item.publishedAt, '2026-11-27T00:00:00.000Z');
    reconstructed += result.text;
    offset = result.nextOffset;
  }
  assert.equal(reconstructed, content);
  const summary = (await tools.invoke('items_read_text', {
    id,
    field: 'summary',
  })) as { text: string; nextOffset: number | null };
  assert.equal(summary.text, 'Short summary');
  assert.equal(summary.nextOffset, null);
  datePrecision = undefined;
  const unspecified = (await tools.invoke('items_read_text', { id })) as {
    item: Record<string, unknown>;
  };
  assert.equal(unspecified.item.publishedAtPrecision, undefined);
  contentHash = 'b'.repeat(64);
  await assert.rejects(
    tools.invoke('items_read_text', {
      id,
      offset: 1,
      contentHash: 'a'.repeat(64),
    }),
    { code: 'ITEM_VERSION_CHANGED' },
  );
  await assert.rejects(tools.invoke('items_read_text', { id, limit: 32_001 }), {
    code: 'INVALID_ARGUMENT',
  });
  await assert.rejects(
    tools.invoke('items_read_text', {
      id: '22222222-2222-4222-8222-222222222222',
    }),
    { code: 'ITEM_NOT_FOUND' },
  );
});

test('item media reads expose bounded image references and never article bodies, remote URLs or non-image attachments', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const image = 'a'.repeat(64),
    attachment = 'b'.repeat(64),
    avatar = 'c'.repeat(64),
    video = 'd'.repeat(64);
  let contentHtml = `<p>BODY_SENTINEL</p><img data-asset-id="${image}"><img data-asset-id="${image}"><img src="https://example.org/REMOTE_SENTINEL"><video data-asset-id="${video}"></video><script>const example='data-asset-id="${video}"';</script>`;
  const tools = createPlatformTools({
    sources: {
      getItem: async (key: string) =>
        key === id
          ? {
              id,
              sourceId: id,
              contentHash: 'e'.repeat(64),
              contentHtml,
              content: 'BODY_SENTINEL',
              extra: { private: 'PRIVATE_SENTINEL' },
              message: { avatarAssetId: avatar },
              attachments: [
                { assetId: attachment, contentType: 'image/png' },
                { assetId: video, contentType: 'video/mp4' },
              ],
            }
          : undefined,
    },
  } as unknown as PlatformServices);
  const result = await tools.invoke('items_media', { id });
  assert.deepEqual(result, {
    itemId: id,
    contentHash: 'e'.repeat(64),
    imageAssetIds: [image, attachment],
    avatarAssetId: avatar,
  });
  assert.doesNotMatch(JSON.stringify(result), /SENTINEL|https:|<img/);
  contentHtml = Array.from(
    { length: 110 },
    (_, n) => `<img data-asset-id="${n.toString(16).padStart(64, '0')}">`,
  ).join('');
  assert.equal(
    ((await tools.invoke('items_media', { id })) as { imageAssetIds: string[] })
      .imageAssetIds.length,
    100,
  );
  await assert.rejects(
    tools.invoke('items_media', { id: '22222222-2222-4222-8222-222222222222' }),
    { code: 'ITEM_NOT_FOUND' },
  );
});
