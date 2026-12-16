import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

function fixture() {
  const calls: { name: string; input: unknown }[] = [];
  const digest = 'd'.repeat(64);
  const refs = {
    workflow: { kind: 'workflow', id: 'biz_inventory', digest },
    bundle: { kind: 'bundle', id: 'inventory', digest },
  } as const;
  const definition = {
    name: '盘点📦',
    service: { name: 'biz_inventory', version: '1.2.0' },
  };
  const packages = {
    workflow: { format: 'omniweaver.workflow/1', definition },
    bundle: {
      format: 'omniweaver.bundle/1',
      key: 'inventory',
      title: '盘点📦',
      version: '1.2.0',
      workflows: [definition],
    },
  };
  let replaced = false;
  const record = (name: string) => async (input: unknown) => {
    calls.push({ name, input });
    return { review: 'c'.repeat(64) };
  };
  const tasks = {
    async listReleases(input: { offset: number; limit: number }) {
      calls.push({ name: 'list', input });
      return {
        items: [
          {
            ...refs.workflow,
            title: '盘点📦',
            version: '1.2.0',
            installedVersion: null,
            status: 'new',
          },
        ],
        nextOffset: null,
      };
    },
    async readRelease(ref: (typeof refs)[keyof typeof refs]) {
      if (replaced || ref.id !== refs[ref.kind].id || ref.digest !== digest)
        throw new CollectionError('APPLICATION_CONFLICT');
      return packages[ref.kind];
    },
    reviewPackage: record('preview-workflow'),
    reviewBundle: record('preview-bundle'),
    installPackage: record('install-workflow'),
    installBundle: record('install-bundle'),
  };
  const tools = createPlatformTools({ tasks } as unknown as PlatformServices);
  return {
    tools,
    refs,
    packages,
    calls,
    replace: () => {
      replaced = true;
    },
  };
}
test('AI release discovery is bounded, owner-only and reads pinned package data in complete Unicode pages', async () => {
  const { tools, refs, packages, calls, replace } = fixture();
  const list = 'services_releases_list';
  await tools.invoke(list, {});
  await tools.invoke(list, { offset: 4, limit: 2 });
  assert.deepEqual(calls, [
    { name: 'list', input: { offset: 0, limit: 20 } },
    { name: 'list', input: { offset: 4, limit: 2 } },
  ]);
  for (const input of [
    { offset: -1 },
    { limit: 0 },
    { limit: 51 },
    { path: '/tmp' },
  ])
    await assert.rejects(tools.invoke(list, input), {
      code: 'INVALID_ARGUMENT',
    });
  await assert.rejects(tools.invoke(list, {}, { taskRun: true } as never), {
    code: 'TASK_TOOL_DENIED',
  });
  for (const query of ['发行目录', '可安装应用']) {
    const result = (await tools.invoke('platform_tools_find', {
      query,
      limit: 1,
    })) as { items: { name: string }[] };
    assert.equal(result.items[0]?.name, list);
  }
  const uri =
    'omniweaver://releases/workflow/biz_inventory/' + refs.workflow.digest;
  let offset: number | null = 0;
  let version: string | undefined;
  let json = '';
  while (offset !== null) {
    const page = (await tools.invoke('platform_resources_read', {
      uri,
      offset,
      version,
      limit: 13,
    })) as { content: string; nextOffset: number | null; version: string };
    assert.ok(page.content.isWellFormed());
    json += page.content;
    offset = page.nextOffset;
    version = page.version;
  }
  assert.deepEqual(JSON.parse(json), packages.workflow);
  replace();
  await assert.rejects(
    tools.invoke('platform_resources_read', { uri, version }),
    { code: 'APPLICATION_CONFLICT' },
  );
});

for (const kind of ['workflow', 'bundle'] as const)
  test(
    'AI ' +
      kind +
      ' resolves only a matching release and rechecks it on install',
    async () => {
      const { tools, refs, packages, calls, replace } = fixture();
      const input = { package: { releaseFile: refs[kind] }, merged: {} };
      const prefix = 'services_' + (kind === 'workflow' ? 'package' : 'bundle');
      const review = 'c'.repeat(64);
      const expectedRelease = 'b'.repeat(64);
      await tools.invoke(prefix + '_preview', input);
      await tools.invoke(prefix + '_install', {
        ...input,
        review,
        expectedRelease,
      });
      assert.deepEqual(calls, [
        {
          name: 'preview-' + kind,
          input: { package: packages[kind], merged: {} },
        },
        {
          name: 'install-' + kind,
          input: {
            package: packages[kind],
            merged: {},
            review,
            expectedRelease,
          },
        },
      ]);
      const wrong = kind === 'workflow' ? 'bundle' : 'workflow';
      await assert.rejects(
        tools.invoke(prefix + '_preview', {
          package: { releaseFile: refs[wrong] },
        }),
        { code: 'APPLICATION_CONFLICT' },
      );
      replace();
      await assert.rejects(
        tools.invoke(prefix + '_install', {
          ...input,
          review,
          expectedRelease,
        }),
        { code: 'APPLICATION_CONFLICT' },
      );
      assert.equal(calls.length, 2);
    },
  );
