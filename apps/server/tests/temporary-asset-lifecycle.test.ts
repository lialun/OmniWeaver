import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTemporaryAssetStore } from '../src/persistence/temporary-assets.ts';

test('an expired preview cleanup cannot delete a concurrently renewed copy of the same content', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ow-preview-renewal-'));
  const store = createTemporaryAssetStore(root, { contentAddressed: true });
  const input = {
    bytes: Buffer.from('preview renewal fixture'),
    contentType: 'image/png',
    sourceUrl: 'https://fixture.example/image',
  };
  const expired = await store.save({ ...input, ttlMs: -1 });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const originalRead = fs.readFile;
  let paused = false;
  const read = async (...args: Parameters<typeof fs.readFile>) => {
    const result = await originalRead(...args);
    if (
      !paused &&
      String(args[0]) ===
        join(root, 'temporary-content', expired.assetId + '.json')
    ) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  t.mock.method(fs, 'readFile', read as typeof fs.readFile);
  syncBuiltinESMExports();
  let cleaning: Promise<number> | undefined,
    saving: ReturnType<typeof store.save> | undefined;
  try {
    cleaning = store.cleanup();
    await entered.promise;
    saving = store.save({ ...input, ttlMs: 60_000 });
    await Promise.race([
      saving,
      new Promise<void>((resolve) => setTimeout(resolve, 100)),
    ]);
    release.resolve();
    await cleaning;
    const renewed = await saving;
    assert.equal(renewed.assetId, expired.assetId);
    assert.equal(
      (await store.get(renewed.assetId))?.body.toString(),
      input.bytes.toString(),
    );
  } finally {
    release.resolve();
    await Promise.allSettled([cleaning, saving]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const contentAddressed of [false, true]) {
  test(`startup recovery removes incomplete temporary pairs and preserves valid TTL content: ${contentAddressed}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7) });
    const root = await fs.mkdtemp(join(tmpdir(), 'ow-temporary-recovery-'));
    const store = createTemporaryAssetStore(root, { contentAddressed });
    try {
      const asset = await store.save({
        bytes: Buffer.from('valid temporary fixture'),
        contentType: 'text/plain',
        sourceUrl: 'https://fixture.example/temporary',
      });
      const directory = join(
        root,
        contentAddressed ? 'temporary-content' : 'temporary',
      );
      const raw = contentAddressed
        ? '1'.repeat(64)
        : '11111111-1111-4111-8111-111111111111';
      const metadata = contentAddressed
        ? '2'.repeat(64)
        : '22222222-2222-4222-8222-222222222222';
      await fs.writeFile(join(directory, raw), 'incomplete bytes');
      await fs.writeFile(
        join(directory, metadata + '.json'),
        JSON.stringify({
          assetId: metadata,
          bytes: 99,
          expiresAt: '2099-01-01T00:00:00.000Z',
        }),
      );
      await fs.writeFile(
        join(directory, '.incoming-33333333-3333-4333-8333-333333333333'),
        'incomplete stream',
      );
      const reopened = createTemporaryAssetStore(root, { contentAddressed });
      await reopened.recover();
      assert.deepEqual(
        new Set(await fs.readdir(directory)),
        new Set([asset.assetId, asset.assetId + '.json']),
      );
      assert.equal(
        (await reopened.get(asset.assetId))?.body.toString(),
        'valid temporary fixture',
      );
      const cancel = new AbortController();
      cancel.abort();
      await assert.rejects(reopened.recover(cancel.signal), {
        name: 'AbortError',
      });
      assert.ok(await reopened.metadata?.(asset.assetId));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
