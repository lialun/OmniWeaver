import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import { createTemporaryAssetStore } from '../src/persistence/temporary-assets.ts';
import {
  createMediaVolume,
  probeMediaVolume,
} from '../src/source/media-volume.ts';
import { createSourceStorage } from '../src/source/storage.ts';
import { createSourceService } from '../src/source/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import type { RepairService } from '../src/repair/service.ts';
import { setup } from './helpers.ts';

test('media volume counts filesystem fragments rather than transfer blocks', async () => {
  const stats = {
    bsize: 1024n * 1024n,
    frsize: 4096n,
    blocks: 242837545n,
    bavail: 57049217n,
    files: 100n,
    ffree: 25n,
  };
  const probe = probeMediaVolume('/assets', async (path) => {
    assert.equal(path, '/assets');
    return stats;
  });
  assert.deepEqual(await probe(), {
    totalBytes: 994662584320,
    availableBytes: 233673592832,
    inodesExhausted: false,
  });
  const fallback = probeMediaVolume('/assets', async () => ({
    ...stats,
    bsize: 4096n,
    frsize: 0n,
  }));
  assert.deepEqual(await fallback(), await probe());
});

test('media capacity reserves concurrent space and allows the next write after recovery', async () => {
  let availableBytes = 60;
  const volume = createMediaVolume(async () => ({
    totalBytes: 1000,
    availableBytes,
  }));
  let started!: () => void;
  let finish!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const first = volume.write(8, async () => {
    started();
    await wait;
  });
  await writing;
  try {
    await assert.rejects(
      volume.write(3, async () => assert.fail()),
      /MEDIA_STORAGE_LOW/,
    );
    assert.equal((await volume.status())?.blocked, false);
  } finally {
    finish();
    await first;
  }
  availableBytes = 50;
  assert.equal((await volume.status())?.blockedReason, 'bytes');
  await assert.rejects(
    volume.write(1, async () => assert.fail()),
    /MEDIA_STORAGE_LOW/,
  );
  availableBytes = 51;
  assert.equal(await volume.write(1, async () => 'saved'), 'saved');
});

test('protected asset writers clean incomplete streams and keep earlier media readable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omni-storage-'));
  try {
    let free = 80;
    const volume = createMediaVolume(async () => ({
      totalBytes: 1000,
      availableBytes: free,
    }));
    const assets = createFileAssetStore(dir, volume.write);
    const temporary = createTemporaryAssetStore(dir, { write: volume.write });
    const preview = createTemporaryAssetStore(dir, {
      contentAddressed: true,
      write: volume.write,
    });
    const input = {
      contentType: 'video/mp4',
      sourceUrl: 'https://example.test/video',
    };
    const saved = await assets.save({
      ...input,
      bytes: Buffer.from('existing'),
    });
    await assert.rejects(
      assets.saveStream({
        ...input,
        maxBytes: 100,
        body: (async function* () {
          yield Buffer.from('first block');
          free = 50;
          yield Buffer.from('next block');
        })(),
      }),
      /MEDIA_STORAGE_LOW/,
    );
    assert.deepEqual((await readdir(dir)).sort(), [
      saved.assetId,
      saved.assetId + '.json',
    ]);
    for (const store of [assets, temporary, preview])
      await assert.rejects(
        store.save({ ...input, bytes: Buffer.from('blocked') }),
        /MEDIA_STORAGE_LOW/,
      );
    assert.equal(
      (await assets.get(saved.assetId))?.body.toString(),
      'existing',
    );
    free = 100;
    const recovered = await preview.saveStream!({
      ...input,
      body: (async function* () {
        yield Buffer.from('recovered');
      })(),
      maxBytes: 20,
    });
    assert.equal(
      (await preview.get(recovered.assetId))?.body.toString(),
      'recovered',
    );
    assert.ok((await probeMediaVolume(dir)()).totalBytes > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('source storage counts saved values, links large files and estimates shared media conservatively', async () => {
  const app = await setup();
  const dir = await mkdtemp(join(tmpdir(), 'omni-storage-'));
  const assets = createFileAssetStore(dir);
  const volume = createMediaVolume(probeMediaVolume(dir));
  const service = createSourceStorage(app.store, assets, volume);
  try {
    const config = {
      name: 'Storage fixture',
      enabled: false,
      intervalSeconds: 60,
      type: 'rss',
      url: 'https://example.test/feed',
      code: rssTemplate,
      config: {},
    };
    const first = await app.engine.saveSource(config);
    const second = await app.engine.saveSource({ ...config, name: 'Second' });
    const shared = await assets.save({
      bytes: Buffer.from('shared'),
      sourceId: first.id,
      contentType: 'image/png',
      sourceUrl: config.url,
    });
    const sole = await assets.save({
      bytes: Buffer.from('source only'),
      sourceId: first.id,
      contentType: 'video/mp4',
      sourceUrl: config.url,
    });
    await assets.claim(second.id, shared.assetId);
    const imported = await app.engine.importItems(first.id, [
      {
        externalId: 'a',
        title: 'Shared',
        attachments: [{ assetId: shared.assetId, contentType: 'image/png' }],
      },
      {
        externalId: 'b',
        title: 'Sole',
        attachments: [{ assetId: sole.assetId, contentType: 'video/mp4' }],
      },
    ]);
    assert.equal(imported.status, 'succeeded');
    const items = await app.store.listItems(first.id, 2, 0);
    const sharedItem = items.find(({ externalId }) => externalId === 'a')!;
    const soleItem = items.find(({ externalId }) => externalId === 'b')!;
    service.schedule([first.id, second.id]);
    await service.close();
    assert.equal(
      service.usage(first.id)?.mediaBytes,
      shared.bytes + sole.bytes,
    );
    assert.ok((service.usage(first.id)?.dataBytes ?? 0) > 0);
    const detail = await service.detail(first.id);
    assert.equal(detail.files[0].itemId, soleItem.id);
    assert.equal((await service.deletionPreview(sharedItem)).mediaBytes, 0);
    const confirmation = await service.deletionPreview(soleItem);
    assert.equal(confirmation.mediaBytes, sole.bytes);
    await app.db.query(
      "INSERT INTO collection_changes(sequence,item_id,source_id,content_hash,content_kind) VALUES(1,$1,$2,$3,'document')",
      [soleItem.id, first.id, soleItem.contentHash],
    );
    assert.equal((await service.deletionPreview(soleItem)).protected, true);
    const sources = createSourceService({
      engine: app.engine,
      locks: createLockManager(),
      repair: {} as RepairService,
      storage: service,
    });
    await assert.rejects(
      sources.deleteItem(soleItem.id, confirmation),
      /STORAGE_ITEM_PROTECTED/,
    );
    assert.ok(await app.store.getItem(soleItem.id));
  } finally {
    await service.close();
    await app.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
