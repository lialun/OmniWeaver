import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceInputSchema } from '../src/contracts.ts';
import { collectorContract } from '../src/development.ts';
import { MAX_MEDIA_ASSET_BYTES, MAX_ASSET_PUT_BYTES } from '@omniweaver/collector-sdk/host';

test('published collection limits match the managed asset ceiling', () => {
  const { runtime } = collectorContract();
  assert.equal(MAX_MEDIA_ASSET_BYTES, 1073741824);
  assert.equal(runtime.http.maxBinaryBytes, MAX_MEDIA_ASSET_BYTES);
  assert.equal(runtime.assets.maxBinaryBytes, MAX_MEDIA_ASSET_BYTES);
  assert.equal(runtime.assets.maxTotalBytesPerRun, MAX_MEDIA_ASSET_BYTES);
  assert.equal(runtime.assets.maxPutBytes, MAX_ASSET_PUT_BYTES);
});

test('all source types use the same definition; workflow ownership is not part of a source', () => {
  for (const type of ['rss', 'web', 'api', 'custom']) {
    const input = {
      url: 'https://example.com/feed',
      name: type,
      type,
      code: 'export default async function() { return []; }',
      config: {},
    };
    assert.equal(sourceInputSchema.parse(input).enabled, false);
    assert.equal(
      sourceInputSchema.safeParse({ ...input, workflowId: 'later' }).success,
      false,
    );
  }
});
test('sources cannot self-declare a network allowlist', () => {
  const input = {
    url: 'https://example.com/feed',
    name: 'feed',
    type: 'rss',
    code: 'code',
  };
  assert.equal(sourceInputSchema.safeParse(input).success, true);
  assert.equal(
    sourceInputSchema.safeParse({
      ...input,
      allowedOrigins: ['https://example.com'],
    }).success,
    false,
  );
});
