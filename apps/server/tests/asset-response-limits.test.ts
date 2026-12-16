import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createTemporaryAssetStore } from '../src/persistence/temporary-assets.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

test('asset tools return large-file metadata without buffering media; binary resources are bounded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ow-asset-response-'));
  const assets = createFileAssetStore(directory);
  const temporaryAssets = createTemporaryAssetStore(directory);
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  let server: ReturnType<typeof createOmniMcpServer> | undefined;
  let client: Client | undefined;
  try {
    const bytes = Buffer.alloc(16 * 1024 * 1024 + 1, 120);
    const video = await assets.save({
      bytes,
      contentType: 'video/mp4',
      sourceUrl: 'https://fixture.example/media',
    });
    const image = await temporaryAssets.save({
      bytes,
      contentType: 'image/png',
      sourceUrl: 'https://fixture.example/image',
    });
    let reads = 0;
    const get = assets.get;
    assets.get = async (...args) => {
      reads++;
      return get(...args);
    };
    const services = {
      assets,
      temporaryAssets,
      docsRoot: join(root, 'docs'),
      skillsRoot: join(root, 'skills/operator'),
      projectRoot: root,
    } as unknown as PlatformServices;
    const tools = createPlatformTools(services);
    const metadata = await tools.call('assets_get', { assetId: video.assetId });
    assert.equal(
      reads,
      0,
      'a video metadata request must not read the entire file',
    );
    assert.deepEqual(metadata.content, []);
    await assert.rejects(tools.call('assets_get', { assetId: image.assetId }), {
      code: 'ASSET_TOO_LARGE',
    });
    server = createOmniMcpServer(services, tools);
    client = new Client({ name: 'fixture', version: '1.0' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    const tooLarge = await client.callTool({
      name: 'assets_get',
      arguments: { assetId: image.assetId },
    });
    assert.equal(tooLarge.isError, true);
    assert.ok(
      tooLarge.structuredContent &&
        typeof tooLarge.structuredContent === 'object' &&
        'code' in tooLarge.structuredContent,
    );
    assert.equal(tooLarge.structuredContent.code, 'ASSET_TOO_LARGE');
    await assert.rejects(
      client.readResource({
        uri: `omniweaver://assets/permanent/${video.assetId}`,
      }),
      /整包读取上限/,
    );
    assert.equal(
      reads,
      1,
      'the bounded resource read stops at metadata before allocating media',
    );
    const small = await assets.save({
      bytes: Buffer.from('fixture document'),
      contentType: 'text/plain',
      sourceUrl: 'https://fixture.example/document',
    });
    const resource = await client.readResource({
      uri: `omniweaver://assets/permanent/${small.assetId}`,
    });
    const content = resource.contents[0];
    assert.ok(content && 'blob' in content);
    assert.equal(
      content.blob,
      Buffer.from('fixture document').toString('base64'),
    );
    const preview = await temporaryAssets.save({
      bytes: Buffer.from('fixture image'),
      contentType: 'image/png',
      sourceUrl: 'https://fixture.example/small-image',
    });
    const retrieved = await tools.call('assets_get', {
      assetId: preview.assetId,
    });
    assert.equal(
      retrieved.content[0]?.data,
      Buffer.from('fixture image').toString('base64'),
    );
  } finally {
    await client?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
