import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileAssetStore } from '../src/host/assets.ts';
const signatures: [string, Buffer][] = [
  ['image/jpeg', Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70])],
  ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
  ['image/gif', Buffer.from('GIF89a')],
  ['image/webp', Buffer.from('RIFF0000WEBP')],
];
for (const [expected, prefix] of signatures)
  test(
    'streamed resource metadata recognizes ' +
      expected +
      ' independently of upstream MIME',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'ow-asset-type-'));
      const store = createFileAssetStore(directory);
      const body = Buffer.concat([prefix, Buffer.alloc(200, 7)]);
      try {
        const saved = await store.saveStream({
          body: (async function* () {
            for (const byte of body) yield Buffer.from([byte]);
          })(),
          contentType: 'video/mp2t',
          sourceUrl: 'https://files.example/resource',
          sourceId: 'first',
          maxBytes: body.length,
        });
        assert.equal(saved.contentType, expected);
        assert.deepEqual((await store.get(saved.assetId))!.body, body);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
test('a repeat download repairs legacy MIME metadata without changing bytes, identity or source ownership', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ow-asset-repair-'));
  const store = createFileAssetStore(directory);
  const bytes = Buffer.concat([signatures[0]![1], Buffer.alloc(200, 8)]);
  try {
    const first = await store.save({
      bytes,
      contentType: 'image/jpeg',
      sourceUrl: 'https://files.example/first',
      sourceId: 'first',
    });
    const path = join(directory, first.assetId + '.json');
    const previous = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(
      path,
      JSON.stringify({ ...previous, contentType: 'video/mp2t' }),
    );
    const next = await store.save({
      bytes,
      contentType: 'video/mp2t',
      sourceUrl: 'https://files.example/second',
      sourceId: 'second',
    });
    assert.equal(next.assetId, first.assetId);
    assert.equal(next.contentType, 'image/jpeg');
    assert.equal(next.createdAt, first.createdAt);
    assert.equal(next.sourceUrl, first.sourceUrl);
    assert.equal(await store.hasSourceAsset('first', first.assetId), true);
    assert.equal(await store.hasSourceAsset('second', first.assetId), true);
    assert.equal(
      (await store.metadata(first.assetId))?.contentType,
      'image/jpeg',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test('unknown bytes keep their declared type and a picture extension cannot turn video or HTML into an image', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ow-asset-unknown-'));
  const store = createFileAssetStore(directory);
  try {
    for (const [contentType, bytes] of [
      ['video/mp2t', Buffer.alloc(376, 71)],
      ['text/html', Buffer.from('<html>Access required</html>')],
    ] as const) {
      const saved = await store.save({
        bytes,
        contentType,
        sourceUrl: 'https://files.example/not-an-image.jpg',
      });
      assert.equal(saved.contentType, contentType);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
