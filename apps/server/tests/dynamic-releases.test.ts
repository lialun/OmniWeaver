import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  symlink,
  unlink,
  readdir,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  listDynamicReleases,
  readDynamicRelease,
  releaseFile,
} from '../src/applications/dynamic-releases.ts';

const fixture = async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'ow-dynamic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const example = async (name: string) =>
  readFile(new URL('../../../examples/' + name, import.meta.url), 'utf8');
const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');
const page = { offset: 0, limit: 1 };

test('dynamic catalog lists only valid candidates, pages without code and rejects stale approvals', async (t) => {
  const dir = await fixture(t);
  assert.deepEqual(await listDynamicReleases(page, ''), {
    items: [],
    nextOffset: null,
  });
  const payload = JSON.parse(await example('estimate.application.json'));
  payload.definition.nodes[0].code = "throw new Error('must never execute')";
  const text = JSON.stringify(payload);
  const file = join(dir, 'workflow.biz_estimate.json');
  const bundle = await example('shop.bundle.json');
  await writeFile(file, text);
  await writeFile(join(dir, 'bundle.shop.json'), bundle);
  await writeFile(join(dir, 'bundle.bad.json'), '{');
  await writeFile(join(dir, 'workflow.biz_wrong.json'), text);
  await writeFile(join(dir, 'bundle.biz_estimate.json'), text);
  await writeFile(join(dir, 'collection.json'), text);
  const invalid = JSON.parse(bundle);
  invalid.key = 'different';
  invalid.workflows[0].service.version = '2.0.0';
  await writeFile(join(dir, 'bundle.different.json'), JSON.stringify(invalid));
  const first = await listDynamicReleases(page, dir);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(first.items, [
    {
      kind: 'bundle',
      id: 'shop',
      title: '门店工具',
      version: '1.0.0',
      digest: digest(bundle),
    },
  ]);
  const second = await listDynamicReleases(
    { offset: first.nextOffset, limit: 1 },
    dir,
  );
  const ref = {
    kind: 'workflow' as const,
    id: 'biz_estimate',
    digest: digest(text),
  };
  assert.deepEqual(second, {
    items: [
      {
        ...ref,
        title: payload.definition.name,
        version: payload.definition.service.version,
      },
    ],
    nextOffset: null,
  });
  assert.deepEqual(await readDynamicRelease(ref, dir), payload);
  await assert.rejects(readDynamicRelease({ ...ref, id: 'biz_wrong' }, dir), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  await writeFile(file, text + ' ');
  await assert.rejects(readDynamicRelease(ref, dir), {
    code: 'APPLICATION_CONFLICT',
  });
  await unlink(file);
  await assert.rejects(readDynamicRelease(ref, dir), {
    code: 'APPLICATION_CONFLICT',
  });
});

test('strict release identity, file type and size checks apply to listing and direct reads', async (t) => {
  const dir = await fixture(t);
  const text = (await example('inventory.bundle.json')).padEnd(512 * 1024, ' ');
  const exact = text.slice(
    0,
    text.length - (Buffer.byteLength(text) - 512 * 1024),
  );
  const name = join(dir, 'bundle.inventory.json');
  const ref = {
    kind: 'bundle' as const,
    id: 'inventory',
    digest: digest(exact),
  };
  for (const id of [
    '../inventory',
    'inventory.json',
    '/tmp/file',
    'A',
    'x'.repeat(65),
  ])
    assert.equal(releaseFile.safeParse({ ...ref, id }).success, false);
  assert.equal(
    releaseFile.safeParse({ ...ref, kind: 'workflow' }).success,
    false,
  );
  assert.equal(releaseFile.safeParse({ ...ref, path: 'other' }).success, false);
  assert.equal(releaseFile.safeParse({ ...ref, digest: '00' }).success, false);
  await writeFile(name, exact);
  assert.deepEqual(await readDynamicRelease(ref, dir), JSON.parse(exact));
  await writeFile(name, exact + ' ');
  await assert.rejects(readDynamicRelease(ref, dir), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  assert.deepEqual((await listDynamicReleases(page, dir)).items, []);
  await unlink(name);
  await writeFile(join(dir, 'other'), exact);
  await symlink('other', name);
  await assert.rejects(readDynamicRelease(ref, dir), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  assert.deepEqual((await listDynamicReleases(page, dir)).items, []);
  await symlink(dir, join(dir, 'linked'));
  await assert.rejects(readDynamicRelease(ref, join(dir, 'linked')), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
});

test('publisher stages exact bytes, rejects reusing versions and downgrades, and keeps prior files on failure', async (t) => {
  const dir = await fixture(t);
  const published = join(dir, '.data/releases');
  const input = join(dir, 'input.json');
  const script = fileURLToPath(
    new URL('../../../scripts/publish-dynamic.ts', import.meta.url),
  );
  const publish = () =>
    spawnSync(process.execPath, [script, input], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15000,
    });
  const payload = JSON.parse(await example('estimate.application.json'));
  const write = async (version: string) => {
    payload.definition.service.version = version;
    await writeFile(input, JSON.stringify(payload));
  };
  await write('1.9.0');
  assert.equal(publish().status, 0);
  assert.equal(publish().status, 0);
  const file = join(published, 'workflow.biz_estimate.json');
  const old = await readFile(file, 'utf8');
  payload.definition.name = 'New name';
  await write('1.9.0');
  assert.match(publish().stderr, /APPLICATION_VERSION_REUSED/);
  await write('1.8.5');
  assert.match(publish().stderr, /APPLICATION_DOWNGRADE/);
  assert.equal(await readFile(file, 'utf8'), old);
  await write('1.10.0');
  await writeFile(file + '.tmp', 'another publisher');
  assert.equal(publish().status, 1);
  assert.equal(await readFile(file + '.tmp', 'utf8'), 'another publisher');
  await unlink(file + '.tmp');
  assert.equal(publish().status, 0);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(payload));
  assert.deepEqual(await readdir(published), ['workflow.biz_estimate.json']);
});
