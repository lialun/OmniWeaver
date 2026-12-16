import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTemporaryAssetStore } from '../src/persistence/temporary-assets.ts';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { setup } from './helpers.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';

test('temporary assets use random IDs, TTL and cleanup without touching permanent IDs', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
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
    t.mock.timers.setTime(now + 49);
    assert.equal((await store.get(saved.assetId))?.body.toString(), 'qr');
    t.mock.timers.setTime(now + 50);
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

test('temporary, preview and permanent active documents retain bytes while being isolated from the application origin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-active-asset-response-'));
  const app = await setup();
  const assets = createFileAssetStore(root);
  const temporary = createTemporaryAssetStore(root);
  const preview = createTemporaryAssetStore(root, { contentAddressed: true });
  const token = 'asset-response-fixture-token-only';
  const assetDependencies: Pick<
    ApiDependencies,
    'temporaryAssets' | 'previewAssets'
  > = { temporaryAssets: temporary, previewAssets: preview };
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    assets,
    dependencies: assetDependencies as ApiDependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    for (const [store, label] of [
      [temporary, 'temporary'],
      [preview, 'preview'],
      [assets, 'permanent'],
    ] as const) {
      for (const contentType of ['image/svg+xml', 'text/html']) {
        const bytes = Buffer.from(
          contentType === 'image/svg+xml'
            ? `<svg xmlns="http://www.w3.org/2000/svg"><script>globalThis.activeAsset='${label}';</script></svg>`
            : `<script>globalThis.activeAsset='${label}';</script>`,
        );
        const saved = await store.save({
          bytes,
          contentType,
          sourceUrl: 'https://example.com/untrusted',
        });
        const path =
          label === 'temporary' ? '/api/assets/temporary/' : '/api/assets/';
        const response = await fetch(origin + path + saved.assetId, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(response.status, 200);
        assert.equal(
          response.headers.get('content-disposition'),
          'attachment',
          label + ' ' + contentType,
        );
        const csp = response.headers.get('content-security-policy') ?? '';
        assert.match(csp, /(?:^|;)\s*sandbox(?:;|$)/);
        assert.match(csp, /default-src 'none'/);
        assert.doesNotMatch(csp, /allow-scripts|allow-same-origin/);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      }
    }
    const raster = await temporary.save({
      bytes: Buffer.from('fixture-raster'),
      contentType: 'image/png',
      sourceUrl: 'https://example.com/qr',
    });
    const response = await fetch(
      origin + '/api/assets/temporary/' + raster.assetId,
      { headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(response.headers.get('content-disposition'), 'inline');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
