import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, copyFile, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { setup, feed } from './helpers.ts';
import { createApiServer } from '../src/http/server.ts';

const exec = promisify(execFile);
const skillRoot = new URL(
  '../../../skills/operator/omniweaver-add-source/',
  import.meta.url,
);
function setupFeedWithArticles() {
  return setup({
    requestText: async (url) =>
      url.endsWith('/feed.xml')
        ? feed()
        : '<html><head><title>Example article</title></head><body><article><h1>Example article</h1><p>' +
          'Full body fixture with independently fetched article text. '.repeat(
            12,
          ) +
          '</p></article></body></html>',
  });
}
test('existing-source helper preview retains auth and dependencies while apply sends only the requested patch', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'omniweaver-helper-metadata-'),
  );
  const requests: { method: string; body: unknown }[] = [];
  const source = {
    id: 'test-source',
    name: 'Example feed',
    description: 'Saved description',
    url: 'https://example.com/feed',
    type: 'custom',
    config: { channel: 'one' },
    enabled: false,
    useProxy: true,
    browserProvider: 'chrome',
    intervalSeconds: 3600,
    auth: { driverKey: 'example', connectionId: 'test-connection' },
    dependencies: { 'example-parser': '1.0.0' },
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method!, body: raw ? JSON.parse(raw) : null });
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify(req.method === 'POST' ? { items: [], logs: [] } : source),
    );
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const metadata = join(directory, 'source.json');
    const code = join(directory, 'source.ts');
    await writeFile(metadata, JSON.stringify({ name: 'Updated name' }));
    await writeFile(code, 'export default async () => [];');
    const env = {
      ...process.env,
      API_TOKEN: 'helper-test-only',
      API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    };
    const command = (name: string) =>
      exec(
        'python3',
        [
          fileURLToPath(new URL('scripts/source.py', skillRoot)),
          name,
          '--project-root',
          directory,
          '--id',
          source.id,
          '--source',
          metadata,
          '--code',
          code,
        ],
        { env },
      );
    await command('preview');
    const { id: _id, ...input } = source;
    assert.deepEqual(requests, [
      { method: 'GET', body: null },
      {
        method: 'POST',
        body: {
          ...input,
          name: 'Updated name',
          code: 'export default async () => [];',
        },
      },
    ]);
    requests.length = 0;
    await command('apply');
    assert.deepEqual(requests, [
      { method: 'GET', body: null },
      {
        method: 'PUT',
        body: { name: 'Updated name', code: 'export default async () => [];' },
      },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
test('skill helper reads live contracts, previews, installs and validates repeat collection with its RSS starter', async () => {
  const app = await setupFeedWithArticles();
  const token = 'test-token-skill-integration-only';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const directory = await mkdtemp(join(tmpdir(), 'omniweaver-skill-'));
  const sourcePath = join(directory, 'source.json'),
    codePath = join(directory, 'collector.ts');
  await copyFile(new URL('assets/source.json', skillRoot), sourcePath);
  await copyFile(new URL('assets/rss.ts', skillRoot), codePath);
  const env = {
    ...process.env,
    API_TOKEN: token,
    API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
  const command = async (args: string[]) => {
    const result = await exec(
      'python3',
      [
        fileURLToPath(new URL('scripts/source.py', skillRoot)),
        ...args,
        '--project-root',
        directory,
      ],
      { env },
    );
    assert.equal(result.stdout.includes(token), false);
    return JSON.parse(result.stdout);
  };
  try {
    const contract = await command(['contract']);
    assert.ok(contract.sourceSchema.properties.url);
    assert.ok(contract.sourceSchema.required.includes('type'));
    assert.ok(contract.declarations.includes('summary?: string'));
    const preview = await command([
      'preview',
      '--source',
      sourcePath,
      '--code',
      codePath,
    ]);
    assert.equal(preview.items.length, 2);
    assert.equal(preview.items[0].summary, 'Content');
    assert.ok(
      preview.items.every((item: { content?: string }) =>
        item.content?.includes('Full body fixture'),
      ),
    );
    const installed = await command([
      'apply',
      '--source',
      sourcePath,
      '--code',
      codePath,
    ]);
    assert.equal(installed.enabled, false);
    const current = await command(['get', '--id', installed.id]);
    assert.equal(current.id, installed.id);
    assert.equal(current.code, await readFile(codePath, 'utf8'));
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await command(['run', '--id', installed.id])).status,
        'succeeded',
      );
    assert.equal((await command(['items', '--id', installed.id])).length, 2);
    assert.equal((await command(['runs', '--id', installed.id])).length, 2);
    assert.equal((await command(['list'])).length, 1);
    const saved = (await app.store.getSource(installed.id))!;
    assert.equal(saved.code, await readFile(codePath, 'utf8'));
    assert.equal(saved.url, JSON.parse(await readFile(sourcePath, 'utf8')).url);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('skill RSS template keeps its entry URL independent of collector config', async () => {
  const sourceTemplate = JSON.parse(
    await readFile(new URL('assets/source.json', skillRoot), 'utf8'),
  );
  const collectorTemplate = await readFile(
    new URL('assets/rss.ts', skillRoot),
    'utf8',
  );
  const app = await setupFeedWithArticles();
  try {
    const source = await app.engine.saveSource({
      ...sourceTemplate,
      code: collectorTemplate,
      config: {},
      url: 'https://example.com/feed.xml',
    });
    const result = await app.engine.preview({
      ...sourceTemplate,
      code: collectorTemplate,
      config: {},
      url: 'https://example.com/feed.xml',
    });
    assert.equal(result.items.length, 2);
    assert.equal(source.config.url, undefined);
  } finally {
    await app.db.close();
  }
});
