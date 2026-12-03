import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import type { AssetStore } from '@omniweaver/collector-sdk/host';
import { imageFingerprint } from '../src/source/image-fingerprint.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const assetId = 'a'.repeat(64);
const store = (body: Buffer) =>
  ({
    get: async () => ({ asset: { assetId, bytes: body.length }, body }),
  }) as unknown as AssetStore;
const distance = (a: string, b: string) =>
  [...a].reduce(
    (n, c, i) =>
      n +
      (parseInt(c, 16) ^ parseInt(b[i]!, 16)).toString(2).replace(/0/g, '')
        .length,
    0,
  );
async function fixture() {
  return sharp(
    Buffer.from(
      `<svg width="960" height="720"><rect width="960" height="720" fill="white"/><rect x="30" y="30" width="240" height="110" fill="#234"/><circle cx="730" cy="220" r="120" fill="#b52"/><path d="M50 650 L200 420 L400 590 L570 280 L850 480" fill="none" stroke="black" stroke-width="18"/><text x="30" y="210" font-size="32">Example chart 123</text><text x="50" y="350" font-size="26">A message with conditions.</text></svg>`,
    ),
  )
    .png()
    .toBuffer();
}
test('perceptual signatures survive JPEG recompression and resizing without sharing file hashes', async () => {
  const original = await fixture();
  const a = await imageFingerprint(store(original), assetId);
  assert.ok(a.fingerprint);
  for (const [format, quality] of [
    ['jpeg', 45],
    ['jpeg', 75],
    ['webp', 70],
  ] as const) {
    const changed = await sharp(original)
      .resize(720, 540)
      .toFormat(format, { quality })
      .toBuffer();
    assert.notDeepEqual(changed, original);
    const b = await imageFingerprint(store(changed), 'b'.repeat(64));
    assert.ok(b.fingerprint);
    assert.ok(
      distance(a.fingerprint.hash, b.fingerprint.hash) <= 8,
      `distance=${distance(a.fingerprint.hash, b.fingerprint.hash)}, quality=${quality}`,
    );
    assert.equal(
      b.fingerprint.width / b.fingerprint.height,
      a.fingerprint.width / a.fingerprint.height,
    );
  }
  const other = await sharp(original).flop().toBuffer();
  const b = await imageFingerprint(store(other), assetId);
  assert.ok(b.fingerprint);
  assert.ok(distance(a.fingerprint.hash, b.fingerprint.hash) > 8);
});
test('fingerprints fall back for blank, malformed, unsupported and oversized images', async () => {
  const blank = await sharp({
    create: { width: 100, height: 100, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  for (const body of [
    blank,
    Buffer.from('invalid'),
    Buffer.from('<svg width="50" height="50"/>'),
  ])
    assert.equal(
      (await imageFingerprint(store(body), assetId)).fingerprint,
      null,
    );
  const oversized = {
    metadata: async () => ({ bytes: 17 * 1024 * 1024 }),
    get: async () => {
      throw Error('must not read oversized asset');
    },
  } as unknown as AssetStore;
  assert.equal(
    (await imageFingerprint(oversized, assetId)).reason,
    'too_large',
  );
  assert.equal(
    (
      await imageFingerprint(
        { get: async () => undefined } as unknown as AssetStore,
        assetId,
      )
    ).reason,
    'not_found',
  );
});
test('the shared tool returns only managed-image metadata and needs no model', async () => {
  const original = await fixture();
  const tools = createPlatformTools({
    assets: store(original),
  } as PlatformServices);
  const result = await tools.call('assets_image_fingerprint', { assetId });
  assert.equal(
    (result.value as { fingerprint: { algorithm: string } }).fingerprint
      .algorithm,
    'phash256-v1',
  );
  assert.equal(
    result.content.some((c) => c.type === 'image'),
    false,
  );
  assert.equal(
    JSON.stringify(result).includes(original.toString('base64')),
    false,
  );
  await assert.rejects(
    tools.call('assets_image_fingerprint', {
      assetId: 'https://example.com/image.png',
    }),
  );
});
