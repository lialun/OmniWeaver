import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTemporaryAssetStore } from '../src/persistence/temporary-assets.ts';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';

test('temporary assets use random IDs, TTL and cleanup without touching permanent IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omniweaver-temp-assets-'));
  try {
    const store = createTemporaryAssetStore(root);
    const saved = await store.save({
      bytes: Buffer.from('qr'),
      contentType: 'image/png',
      sourceUrl: 'http://127.0.0.1/login',
      ttlMs: 50,
    });
    assert.match(saved.assetId, /^[0-9a-f-]{36}$/);
    assert.equal((await store.get(saved.assetId))?.body.toString(), 'qr');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(await store.get(saved.assetId), undefined);
    await store.cleanup();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('report preview assets keep content-addressed IDs and expire without deleting permanent assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omniweaver-preview-assets-'));
  try {
    const permanent = createFileAssetStore(root);
    const preview = createTemporaryAssetStore(root, { contentAddressed: true });
    const input = {
      bytes: Buffer.from('image'),
      contentType: 'image/png',
      sourceUrl: 'https://example.com/image',
    };
    const saved = await permanent.save(input);
    const temporary = await preview.save({ ...input, ttlMs: -1 });
    assert.match(temporary.assetId, /^[a-f0-9]{64}$/);
    assert.equal(temporary.assetId, saved.assetId);
    assert.equal(await preview.cleanup(), 1);
    assert.equal(await preview.get(temporary.assetId), undefined);
    assert.equal(
      (await permanent.get(saved.assetId))?.body.toString(),
      'image',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('content-addressed previews stream writes and bounded range reads without a full-buffer read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omniweaver-preview-stream-'));
  try {
    const store = createTemporaryAssetStore(root, { contentAddressed: true });
    async function* chunks() {
      yield Buffer.from('abc');
      yield Buffer.from('def');
    }
    const asset = await store.saveStream!({
      body: chunks(),
      maxBytes: 6,
      sourceId: 'preview-source',
      contentType: 'application/octet-stream',
      sourceUrl: 'https://example.test/file',
    });
    assert.equal(
      (await readdir(join(root, 'temporary-content'))).includes('sources'),
      false,
    );
    assert.equal((await store.metadata!(asset.assetId))?.bytes, 6);
    const opened = await store.open!(asset.assetId, { start: 1, end: 3 });
    const parts: Buffer[] = [];
    for await (const chunk of opened!.body) parts.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(parts).toString(), 'bcd');
    await assert.rejects(
      store.saveStream!({
        body: chunks(),
        maxBytes: 5,
        contentType: 'application/octet-stream',
        sourceUrl: 'https://example.test/over',
      }),
      /ASSET_TOO_LARGE/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
