import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { openApplications } from '../src/applications/catalog.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { createMarketplace } from '../src/marketplace/service.ts';
import { resolvePlan, parsePackage } from '../src/marketplace/contracts.ts';
import { createTopicService } from '../src/topics/service.ts';
import { createTableService } from '../src/tables/service.ts';
import { loadShelf, checkPublic } from '../src/marketplace/library.ts';

async function fixture(t: TestContext) {
  const { db, settingsStore } = await setup();
  const applications = await openApplications(db, 'empty');
  const llm = createLlmClient();
  const tasks = createTaskService({
    store: createTaskStore(db),
    settings: createLlmSettings(settingsStore, llm),
    llm,
    collectionEnabled: () => applications.enabled('collection'),
    execute: fixtureExecute,
    tools: () => {
      throw Error('No grants');
    },
  });
  t.after(async () => {
    await tasks.close();
    await db.close();
  });
  const tables = createTableService(db),
    topics = createTopicService(db, applications);
  const marketplace = createMarketplace({
    db,
    applications,
    tasks,
    tables,
    topics,
    settingsStore,
  });
  const shared = {
    operationExecutor: fixtureExecute,
    marketplace,
    tables,
    applications,
    tasks,
    topics,
    settings: settingsStore,
    skillsRoot: defaultSkillsRoot,
    docsRoot: '/unavailable',
  } as PlatformServices;
  const tools = createPlatformTools(shared);
  async function connect(compact = false) {
    const server = createOmniMcpServer(
      shared,
      tools,
      undefined,
      undefined,
      compact,
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'fixture', version: '1' });
    await server.connect(b);
    await client.connect(a);
    await client.listTools();
    t.after(async () => {
      await client.close();
      await server.close();
    });
    return async (name: string, input: Record<string, unknown>) => {
      const result = await client.callTool(
        compact
          ? { name: 'platform_tool_call', arguments: { name, input } }
          : { name, arguments: input },
      );
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent;
    };
  }
  return {
    db,
    applications,
    tasks,
    marketplace,
    topics,
    tables,
    tools,
    connect,
  };
}
test('marketplace resolves unique dependency names once and rejects missing, cycles and major conflicts', () => {
  const entry = (
    name: string,
    requires: Record<string, string> = {},
    version = '1.0.0',
  ) => ({ name, version, requires });
  const items = [
    entry('root', { a: '1.0.0', b: '1.0.0' }),
    entry('a', { lib: '1.0.0' }),
    entry('b', { lib: '1.2.0' }),
    entry('lib', {}, '1.2.0'),
  ];
  const shelf = new Map(items.map((i) => [i.name, i]));
  const current = new Map([['lib', entry('lib')]]);
  assert.deepEqual(
    resolvePlan('root', shelf, current).map((i) => i.name),
    ['lib', 'a', 'b', 'root'],
  );
  shelf.set('lib', entry('lib', { root: '1.0.0' }, '1.2.0'));
  assert.throws(() => resolvePlan('root', shelf, current), /循环依赖/);
  shelf.delete('lib');
  assert.throws(() => resolvePlan('root', shelf, new Map()), /缺少依赖/);
  shelf.set('lib', entry('lib', {}, '2.0.0'));
  assert.throws(() => resolvePlan('root', shelf, new Map()), /主版本/);
});
test('review in compact MCP, install over full MCP, run a standalone library with an exact release', async (t) => {
  const { marketplace, tasks, connect, tools } = await fixture(t);
  const thin = await connect(true),
    full = await connect();
  const target = { name: 'money-normalizer' };
  const found = await marketplace.list({ query: '元转分' });
  assert.equal(found.total, 1);
  const plan = (await thin('marketplace_preview', target)) as {
    review: string;
  };
  assert.equal(tasks.publications(true).length, 0);
  await full('marketplace_install', { target, review: plan.review });
  const [item] = tasks.publications(true);
  const installed = await marketplace.list({ installedOnly: true });
  assert.equal(installed.total, 1);
  assert.equal(installed.items[0].name, target.name);
  assert.equal(item.name, 'biz_money_normalizer');
  assert.ok(item.paused);
  await tasks.changePublication({
    name: item.name,
    action: 'resume',
    release: item.release,
  });
  const current = tasks.publications()[0];
  const result = (await tools.invoke(current.name, {
    release: current.release,
    requestId: randomUUID(),
    input: { text: '12.30' },
  })) as { output: unknown };
  assert.deepEqual(result.output, { fen: 1230 });
  await assert.rejects(marketplace.install({ target, review: plan.review }), {
    code: 'APPLICATION_CONFLICT',
  });
});
test('empty installation installs all native dependencies and protects retained topics', async (t) => {
  const { applications, marketplace, topics, db } = await fixture(t);
  const target = { name: 'reading-desk' };
  const { review, actions } = await marketplace.preview(target);
  assert.deepEqual(
    actions.map((a) => a.name),
    ['collection', 'topics', 'reading-desk'],
  );
  const result = await marketplace.install({ target, review });
  assert.equal((await topics.list()).length, 1);
  assert.equal((await openApplications(db)).enabled('collection'), true);
  await assert.rejects(
    applications.change({
      action: 'disable',
      id: 'topics',
      revision: result.revision,
    }),
    { code: 'APPLICATION_DEPENDENCY' },
  );
  const item = await marketplace.read(target);
  await marketplace.remove({
    ...target,
    digest: item.installed!.digest,
    revision: result.revision,
  });
  assert.equal((await topics.list()).length, 1);
});
test('a late write failure rolls back dependencies, tables and task publication together', async (t) => {
  const { applications, marketplace, db, tasks, tables } = await fixture(t);
  const p = (await loadShelf()).get('estimate')!;
  const table = {
    id: 'test_rows',
    title: 'Example',
    schema: { type: 'object', properties: { title: { type: 'string' } } },
  };
  const target = {
    package: {
      ...p,
      name: 'broken-import',
      requires: { repair: '1.0.0' },
      resources: [
        ...p.resources,
        { kind: 'table', id: 'a', definition: table },
        { kind: 'table', id: 'b', definition: table },
      ],
    },
  };
  const { review } = await marketplace.preview(target);
  await assert.rejects(marketplace.install({ target, review }), {
    code: 'TABLE_REVISION_CONFLICT',
  });
  assert.equal(applications.list().revision, 1);
  assert.equal(applications.enabled('repair'), false);
  assert.equal(tasks.publications(true).length, 0);
  assert.equal((await tables.list()).length, 0);
  assert.equal(
    (await db.query('SELECT id FROM application_packages')).rows.length,
    0,
  );
});
test('workflow bundles publish with tables and application exports exclude row data', async (t) => {
  const { marketplace, tasks } = await fixture(t);
  const target = { name: 'inventory' };
  const { review } = await marketplace.preview(target);
  await marketplace.install({ target, review });
  const { items } = await tasks.listBundles({});
  assert.equal(items.length, 1);
  const item = items[0];
  const draft = await marketplace.build({
    manifest: {
      name: 'my-inventory',
      title: 'Stock',
      description: 'Count',
      version: item.version,
      license: 'MIT',
    },
    resources: [
      { kind: 'bundle', id: 'main', from: item.key, revision: item.release },
    ],
  });
  assert.equal(draft.file, 'my-inventory.json');
  assert.throws(() => parsePackage({ ...draft.package, name: 'collection' }));
  assert.throws(() =>
    checkPublic({ ...draft.package, description: 'sk-' + 'x'.repeat(22) }),
  );
});

test('replayed reviews, missing dependencies, name hijacks and same-version replacements fail closed', async (t) => {
  const { marketplace, applications, tasks } = await fixture(t);
  const pack = (await loadShelf()).get('estimate')!;
  const target = { package: { ...pack, name: 'local-estimate' } };
  const { review } = await marketplace.preview(target);
  await applications.change({
    action: 'install',
    id: 'collection',
    revision: 1,
  });
  await assert.rejects(marketplace.install({ target, review }), {
    code: 'APPLICATION_CONFLICT',
  });
  assert.equal(tasks.publications(true).length, 0);
  await marketplace.install({
    target,
    review: (await marketplace.preview(target)).review,
  });
  await assert.rejects(
    marketplace.preview({
      package: { ...target.package, title: 'silent replacement' },
    }),
    { code: 'APPLICATION_VERSION_REUSED' },
  );
  await assert.rejects(
    marketplace.preview({ package: { ...pack, name: 'foreign-estimate' } }),
    { code: 'TASK_SERVICE_CONFLICT' },
  );
  await assert.rejects(
    marketplace.preview({
      package: { ...pack, requires: { unknown: '1.0.0' }, name: 'missing' },
    }),
    { code: 'APPLICATION_DEPENDENCY' },
  );
});
test('installing a Skill saves a template, activation is explicit and cannot replace another local edit', async (t) => {
  const { marketplace, tools } = await fixture(t);
  const manifest = {
    name: 'quote-guide',
    title: 'Quote',
    description: 'Calculate',
    version: '1.0.0',
    license: 'MIT',
  };
  const definition = {
    id: 'instance-quote',
    description: 'Calculate',
    content: 'Use integer cents.',
  };
  const draft = await marketplace.build({
    manifest,
    resources: [{ kind: 'skill', id: 'guide', definition }],
  });
  const target = { package: draft.package };
  const { review } = await marketplace.preview(target);
  await marketplace.install({ target, review });
  await assert.rejects(
    tools.invoke('settings_guidance_get', { id: definition.id }),
    { code: 'GUIDANCE_NOT_FOUND' },
  );
  const op = { name: manifest.name, digest: draft.digest, resource: 'guide' };
  await marketplace.activate(op);
  await assert.rejects(marketplace.activate(op), { code: 'GUIDANCE_CHANGED' });
  const result = (await tools.invoke('settings_guidance_get', {
    id: definition.id,
  })) as { entry: typeof definition };
  assert.equal(result.entry.content, definition.content);
});
test('restoring a withdrawn package uses its original task and never duplicates records', async (t) => {
  const { marketplace, tasks } = await fixture(t);
  const target = { name: 'estimate' };
  const { revision } = await marketplace.install({
    target,
    review: (await marketplace.preview(target)).review,
  });
  const item = tasks.publications(true)[0];
  const digest = (await marketplace.read(target)).installed!.digest;
  await assert.rejects(marketplace.remove({ ...target, revision, digest }), {
    code: 'APPLICATION_DEPENDENCY',
  });
  await tasks.changePublication({
    name: item.name,
    release: item.release,
    action: 'withdraw',
  });
  await marketplace.remove({ ...target, revision, digest });
  const plan = await marketplace.preview(target);
  assert.equal(plan.actions[0].action, 'restore');
  await marketplace.install({ target, review: plan.review });
  assert.equal(tasks.publications(true)[0].taskId, item.taskId);
});
test('a custom service requires explicit merge on a market upgrade and rejects a stale plan', async (t) => {
  const { marketplace, tasks } = await fixture(t);
  const shelf = await loadShelf();
  const base = { ...shelf.get('estimate')!, name: 'custom-sale' };
  const initial = { package: base };
  await marketplace.install({
    target: initial,
    review: (await marketplace.preview(initial)).review,
  });
  const item = tasks.publications(true)[0];
  const { task } = await tasks.get(item.taskId);
  await tasks.save(
    { ...task.definition, name: 'Local quote' },
    item.taskId,
    item.revision,
  );
  const next = structuredClone(base);
  next.version = '1.1.0';
  const payload = next.resources[0].definition as {
    definition: { service: { version: string } };
  };
  payload.definition.service.version = next.version;
  await assert.rejects(marketplace.preview({ package: next }), {
    code: 'APPLICATION_MERGE_REQUIRED',
  });
  const target = {
    package: next,
    resolutions: {
      main: { merged: { ...payload.definition, name: 'Local quote' } },
    },
  };
  const plan = await marketplace.preview(target);
  const changed = structuredClone(target);
  changed.resolutions.main.merged.name = 'Stale title';
  await assert.rejects(
    marketplace.install({ target: changed, review: plan.review }),
    { code: 'APPLICATION_CONFLICT' },
  );
  await marketplace.install({ target, review: plan.review });
  assert.equal(tasks.publications(true)[0].title, 'Local quote');
  assert.equal(tasks.publications(true)[0].version, next.version);
});
test('read-only distribution snapshots reject changed bytes at the same version and keep the previous candidate', async (t) => {
  const { publishSnapshot, readSnapshot } =
    await import('../src/marketplace/distribution.ts');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'ow-market-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shelf = await loadShelf();
  await publishSnapshot(dir, shelf);
  const before = await readSnapshot(dir);
  assert.deepEqual(shelf, before);
  shelf.get('money-normalizer')!.title = 'Different';
  await assert.rejects(publishSnapshot(dir, shelf), {
    code: 'APPLICATION_VERSION_REUSED',
  });
  assert.deepEqual(await readSnapshot(dir), before);
});
test('an explicit shared package dependency is installed once and cannot be silently removed', async (t) => {
  const { marketplace, applications } = await fixture(t);
  const target = {
    package: {
      name: 'sales-reading',
      title: 'Sales',
      description: 'Sales reference',
      license: 'MIT',
      version: '1.0.0',
      requires: {
        'reading-desk': '1.0.0',
        collection: '1.0.0',
        topics: '1.0.0',
      },
      resources: [
        {
          kind: 'page',
          id: 'page',
          definition: { html: '<main>Sales</main>' },
        },
      ],
    },
  };
  const plan = await marketplace.preview(target);
  assert.deepEqual(
    plan.actions.map((step) => step.name),
    ['collection', 'topics', 'reading-desk', 'sales-reading'],
  );
  await marketplace.install({ target, review: plan.review });
  const current = await marketplace.read({ name: 'reading-desk' });
  await assert.rejects(
    marketplace.remove({
      name: 'reading-desk',
      revision: applications.list().revision,
      digest: current.installed!.digest,
    }),
    { code: 'APPLICATION_DEPENDENCY' },
  );
});
test('topic packing requires a reviewed revision, strips local navigation and derives its app dependency', async (t) => {
  const { topics, applications, marketplace } = await fixture(t);
  await applications.change({ action: 'install', id: 'topics', revision: 1 });
  const saved = await topics.save({
    definition: {
      name: 'My page',
      page: { entry: 'tasks', html: '<main>Orders</main>' },
    },
  });
  const from = {
    kind: 'topic',
    id: 'orders',
    from: saved.id,
    revision: String(saved.revision),
  };
  const manifest = {
    name: 'my-orders',
    title: 'Orders',
    version: '1.0.0',
    license: 'MIT',
    description: 'Review open orders',
  };
  const draft = await marketplace.build({ manifest, resources: [from] });
  assert.ok(draft.package.requires.topics);
  assert.ok(!JSON.stringify(draft.package).includes(saved.id));
  assert.ok(!JSON.stringify(draft.package).includes('"entry"'));
  await assert.rejects(
    marketplace.build({ manifest, resources: [{ ...from, revision: '0' }] }),
    { code: 'APPLICATION_CONFLICT' },
  );
});
test('search paginates a flat catalog and returns active state for reused native apps', async (t) => {
  const { marketplace, connect, applications } = await fixture(t);
  const full = await connect();
  const one = await marketplace.list({ limit: 1 });
  const two = await marketplace.list({ offset: one.nextOffset, limit: 1 });
  assert.ok(one.total >= 12);
  assert.notEqual(one.items[0].name, two.items[0].name);
  const target = { name: 'translation' };
  const preview = (await full('marketplace_preview', target)) as {
    review: string;
  };
  await marketplace.install({ target, review: preview.review });
  assert.equal(applications.enabled('translation'), true);
  assert.equal(applications.enabled('collection'), true);
  const repeated = await marketplace.preview(target);
  assert.deepEqual(
    repeated.actions.map((i) => i.action),
    ['reuse', 'reuse'],
  );
});

test('marketplace exports a reviewed instance operation, installs its dependency and protects the recipient copy', async (t) => {
  const publisher = await fixture(t);
  const recipient = await fixture(t);
  const id = 'topics',
    name = 'topics__compute_units';
  await publisher.applications.change({ action: 'install', id, revision: 1 });
  const operation = {
    name,
    title: 'Calculate units',
    description: 'Double the given amount',
    group: 'topics',
    direct: true,
    handler: {
      kind: 'compute',
      workflow: true,
      input: { amount: 'integer' },
      code: 'export default ({input}:import("@omniweaver/operation").Input)=>Number(input.amount)*2',
    },
  };
  const saved = await publisher.applications.changeOperation({
    action: 'save',
    revision: 2,
    id,
    operation,
  });
  const manifest = {
    name: 'count-units',
    version: '1.0.0',
    title: 'Units',
    description: 'Calculate units',
    license: 'MIT',
  };
  const spec = {
    kind: 'operation',
    from: name,
    revision: String(saved.revision),
    id: 'double',
  };
  const draft = await publisher.marketplace.build({
    manifest,
    resources: [spec],
  });
  assert.ok(draft.package.requires.topics);
  assert.ok(!JSON.stringify(draft.package).includes('"direct"'));
  assert.ok(!JSON.stringify(draft.package).includes('"workflow":true'));
  assert.ok(publisher.applications.workflowToolAvailable(name));
  await assert.rejects(
    publisher.marketplace.build({
      manifest,
      resources: [{ ...spec, revision: '1' }],
    }),
    { code: 'APPLICATION_CONFLICT' },
  );
  await assert.rejects(
    publisher.marketplace.build({
      manifest,
      resources: [{ ...spec, from: 'topics_get' }],
    }),
  );
  await assert.rejects(
    publisher.marketplace.build({
      manifest,
      resources: [
        {
          kind: 'operation',
          id: 'fake',
          definition: {
            id,
            operation: {
              ...operation,
              direct: false,
              handler: { kind: 'binding', key: 'topics_delete' },
            },
          },
        },
      ],
    }),
  );
  const target = { package: draft.package };
  const plan = await recipient.marketplace.preview(target);
  assert.deepEqual(
    plan.actions.map((item) => item.name),
    [id, manifest.name],
  );
  const invoke = await recipient.connect(true);
  await recipient.marketplace.install({ target, review: plan.review });
  await assert.rejects(recipient.tools.invoke(name, { amount: 4 }), {
    code: 'TOOL_NOT_FOUND',
  });
  const local = await recipient.marketplace.read({ name: manifest.name });
  const activate = {
    name: manifest.name,
    digest: local.installed!.digest,
    resource: 'double',
  };
  await invoke('marketplace_activate', activate);
  assert.ok(!recipient.applications.workflowToolAvailable(name));
  assert.deepEqual(await invoke(name, { amount: 4 }), { result: 8 });
  await assert.rejects(recipient.marketplace.activate(activate), {
    code: 'APPLICATION_CONFLICT',
  });
  assert.deepEqual(await recipient.tools.invoke(name, { amount: 4 }), {
    result: 8,
  });
});

test('marketplace search follows the installed official description and keywords across a live release', async (t) => {
  const { applications, marketplace } = await fixture(t);
  const { readBundled } = await import('../src/applications/packages.ts');
  await applications.change({ action: 'install', id: 'topics', revision: 1 });
  const newer = await readBundled('topics');
  newer.manifest.version = '5.0.0';
  newer.manifest.description = 'Monthly category review';
  newer.manifest.keywords = ['quarterly-dashboard'];
  const query = { query: 'quarterly-dashboard' };
  assert.equal((await marketplace.list(query)).total, 0);
  await applications.publish(
    newer,
    applications.list().revision,
    async () => {},
  );
  const { items } = await marketplace.list(query);
  assert.deepEqual(
    items.map((i) => i.name),
    ['topics'],
  );
  assert.equal(items[0].description, newer.manifest.description);
});

test('portable write variant needs recipient activation, cannot override local rules or change service identity', async (t) => {
  const publisher = await fixture(t),
    recipient = await fixture(t);
  const id = 'topics',
    name = 'topics__team';
  await publisher.applications.change({ action: 'install', id, revision: 1 });
  const operation = {
    name,
    title: 'Team',
    description: 'Create a team topic',
    group: 'topics',
    handler: {
      kind: 'variant',
      key: 'topics_save',
      code: "export default ({input}:import('@omniweaver/operation').Input)=>({name:'Team '+input.name})",
    },
  };
  const saved = await publisher.applications.changeOperation({
    id,
    revision: 2,
    action: 'save',
    operation,
  });
  const manifest = {
    name: 'team-labels',
    version: '1.0.0',
    title: 'Team',
    description: 'Save team topics',
    license: 'MIT',
  };
  const draft = await publisher.marketplace.build({
    manifest,
    resources: [
      {
        id: 'create',
        kind: 'operation',
        from: name,
        revision: String(saved.revision),
      },
    ],
  });
  assert.ok(draft.notices.some((line) => line.includes('topics_save')));
  const target = { package: draft.package };
  const plan = await recipient.marketplace.preview(target);
  await recipient.marketplace.install({ target, review: plan.review });
  assert.equal(
    recipient.tools.entries().find((op) => op.name === name),
    undefined,
  );
  const parent = recipient.applications.readOperations({
    id,
    name: 'topics_save',
  });
  assert.ok('current' in parent && parent.current);
  const original = parent.current;
  const prepare =
    "export default ({input}:import('@omniweaver/operation').Input)=>({name:input.name+' local'})";
  await recipient.applications.changeOperation({
    id,
    revision: parent.revision,
    action: 'save',
    operation: { ...original, handler: { ...original.handler, prepare } },
  });
  const local = await recipient.marketplace.read({ name: manifest.name });
  const activate = {
    name: manifest.name,
    digest: local.installed!.digest,
    resource: 'create',
  };
  await recipient.marketplace.activate(activate);
  assert.deepEqual(await recipient.topics.list(), []);
  assert.equal(
    recipient.tools.entries().find((op) => op.name === name)?.effect,
    'write',
  );
  await recipient.tools.invoke(name, { definition: { name: 'Sales' } });
  assert.equal((await recipient.topics.list())[0].name, 'Team Sales local');
  await assert.rejects(recipient.marketplace.activate(activate), {
    code: 'APPLICATION_CONFLICT',
  });
  for (const key of ['topics_delete', 'sources_create', 'topics_list']) {
    await assert.rejects(
      publisher.marketplace.build({
        manifest,
        resources: [
          {
            kind: 'operation',
            id: 'invalid',
            definition: {
              id,
              operation: {
                ...operation,
                handler: { ...operation.handler, key },
              },
            },
          },
        ],
      }),
    );
  }
});

const computationPack = (n: number) => ({
  name: 'order-math',
  title: 'Order calculations',
  description: 'Compute a total',
  license: 'MIT',
  version: '1.0.' + n,
  resources: [
    {
      kind: 'compute',
      id: 'total',
      definition: {
        title: 'Order total',
        description: 'Total value',
        group: 'services',
        entry: { target: 'workspace' },
        fieldTitles: { units: 'Quantity' },
        handler: {
          kind: 'compute',
          input: { units: 'integer' },
          code:
            "export default ({input}:import('@omniweaver/operation').Input)=>Number(input.units)*" +
            n,
        },
      },
    },
  ],
});
test('standalone compute package has no native dependencies, reaches live MCP and survives offline restart', async (t) => {
  const { applications, tools, connect, marketplace, db } = await fixture(t);
  const full = await connect(),
    compact = await connect(true);
  const name = 'app__order_math__total',
    id = 'order-math';
  const pack = computationPack(3),
    target = { package: pack };
  await assert.rejects(tools.invoke(name, { units: 4 }), {
    code: 'TOOL_NOT_FOUND',
  });
  const preview = await marketplace.preview(target);
  assert.deepEqual(
    preview.actions.map((a) => a.name),
    [id],
  );
  assert.ok(!JSON.stringify(preview).includes('export default'));
  await compact('marketplace_install', { target, review: preview.review });
  assert.ok(applications.list().items.every((row) => row.state === 'absent'));
  assert.ok(applications.list().operationEntries.some((e) => e.name === name));
  assert.equal(applications.workflowToolAvailable(name), false);
  assert.deepEqual(await full(name, { units: 4 }), { result: 12 });
  assert.deepEqual(await compact(name, { units: 3 }), { result: 9 });
  const reopened = await openApplications(db, 'empty');
  const next = createPlatformTools({
    applications: reopened,
    operationExecutor: fixtureExecute,
  } as PlatformServices);
  assert.deepEqual(await next.invoke(name, { units: 5 }), { result: 15 });
  const read = applications.readOperations({ id, name });
  assert.ok('current' in read && read.current);
  const derived = {
    ...read.current,
    title: 'Local',
    handler: { ...read.current.handler, workflow: true },
  };
  await applications.changeOperation({
    action: 'save',
    id,
    revision: read.revision,
    operation: derived,
  });
  assert.ok(applications.workflowToolAvailable(name));
  const draft = await marketplace.build({
    manifest: {
      name: 'second-copy',
      title: 'Copy',
      version: '1.0.0',
      description: 'Copy this calculation',
      license: 'MIT',
    },
    resources: [
      {
        kind: 'compute',
        from: name,
        revision: String(applications.list().revision),
        id: 'cost',
      },
    ],
  });
  assert.equal(
    JSON.stringify(draft.package).includes('"workflow":true'),
    false,
  );
  const upgrade = { package: computationPack(5) };
  const review = await marketplace.preview(upgrade);
  await assert.rejects(
    marketplace.install({ target: upgrade, review: review.review }),
    { code: 'APPLICATION_MERGE_REQUIRED' },
  );
  assert.deepEqual(await full(name, { units: 4 }), { result: 12 });
  const resolved = {
    ...upgrade,
    mergedOperations: {
      [name]: {
        ...derived,
        handler: {
          ...derived.handler,
          code: computationPack(6).resources[0].definition.handler.code,
        },
      },
    },
  };
  const resolvedPlan = await marketplace.preview(resolved);
  await assert.rejects(
    marketplace.install({ target: upgrade, review: resolvedPlan.review }),
    { code: 'APPLICATION_CONFLICT' },
  );
  await marketplace.install({ target: resolved, review: resolvedPlan.review });
  assert.deepEqual(await compact(name, { units: 4 }), { result: 24 });
  const current = await marketplace.read({ name: id });
  await marketplace.remove({
    name: id,
    revision: applications.list().revision,
    digest: current.installed!.digest,
  });
  await assert.rejects(tools.invoke(name, { units: 4 }), {
    code: 'TOOL_NOT_FOUND',
  });
  assert.equal(applications.workflowToolAvailable(name), false);
  const restore = { name: id };
  await marketplace.install({
    target: restore,
    review: (await marketplace.preview(restore)).review,
  });
  assert.deepEqual(await full(name, { units: 4 }), { result: 24 });
  await applications.changeOperation({
    action: 'reset',
    id,
    name,
    revision: applications.list().revision,
  });
  assert.deepEqual(await full(name, { units: 4 }), { result: 20 });
});

test('startup isolates a damaged compute package and its indirect dependents', async (t) => {
  const { db, marketplace } = await fixture(t);
  const install = async (pack: unknown) => {
    const target = { package: pack };
    await marketplace.install({
      target,
      review: (await marketplace.preview(target)).review,
    });
  };
  await install(computationPack(1));
  await install({
    ...computationPack(1),
    name: 'order-helper',
    requires: { 'order-math': '1.0.1' },
  });
  await install({
    ...computationPack(1),
    name: 'order-final',
    requires: { 'order-helper': '1.0.1' },
  });
  await install({ ...computationPack(1), name: 'unrelated' });
  await db.query(
    "UPDATE application_packages SET manifest='{}' WHERE id='market:order-math'",
  );
  const reopened = await openApplications(db, 'empty');
  assert.deepEqual(
    reopened.list().computationPackages.map((p) => [p.id, p.state]),
    [
      ['order-final', 'unavailable'],
      ['order-helper', 'unavailable'],
      ['order-math', 'unavailable'],
      ['unrelated', 'enabled'],
    ],
  );
  assert.deepEqual(
    [...reopened.operations().entries.keys()],
    ['app__unrelated__total'],
  );
});

test('standalone tool packages reject reserved names, unsafe grants and foreign service bindings', async (t) => {
  const { marketplace } = await fixture(t);
  const pack = computationPack(1);
  const base = pack.resources[0].definition;
  for (const invalid of [
    { ...pack, name: 'constructor' },
    { ...pack, name: 'a'.repeat(60) },
    { ...pack, resources: [{ ...pack.resources[0], id: 'not-encoded' }] },
    ...[
      { name: 'topics_save' },
      { direct: true },
      { entry: { target: 'source' } },
      { fieldTitles: { missing: 'Unknown' } },
      { handler: { ...base.handler, workflow: true } },
      { handler: { kind: 'binding', key: 'topics_save' } },
    ].map((fields) => ({
      ...pack,
      resources: [{ ...pack.resources[0], definition: { ...base, ...fields } }],
    })),
  ])
    await assert.rejects(marketplace.preview({ package: invalid }));
});

test('a package upgrade extends inputs without breaking live callers, then retires one tool after major version review', async (t) => {
  const { applications, tools, marketplace, connect, db } = await fixture(t);
  const full = await connect(),
    compact = await connect(true);
  const id = 'order-math',
    name = 'app__order_math__total';
  const install = async (
    pack: unknown,
    mergedOperations?: Record<string, unknown>,
  ) => {
    const target = { package: pack, mergedOperations };
    return marketplace.install({
      target,
      review: (await marketplace.preview(target)).review,
    });
  };
  await install(computationPack(1));
  const pack = computationPack(2),
    resource = pack.resources[0];
  const change = (optional?: string[]) => ({
    ...pack,
    resources: [
      {
        ...resource,
        definition: {
          ...resource.definition,
          handler: {
            ...resource.definition.handler,
            input: { units: 'integer', factor: 'integer' },
            ...(optional ? { optional } : {}),
            code: "export default ({input}:import('@omniweaver/operation').Input)=>Number(input.units)*Number(input.factor??1)",
          },
        },
      },
    ],
  });
  await assert.rejects(marketplace.preview({ package: change() }), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  await assert.rejects(marketplace.preview({ package: change(['typo']) }));
  const updated = change(['factor']);
  await install(updated);
  const exported = await marketplace.build({
    manifest: {
      name: 'total-copy',
      title: 'Copy',
      description: 'Copy total',
      version: '1.0.0',
      license: 'MIT',
    },
    resources: [
      {
        id: 'total',
        kind: 'compute',
        from: name,
        revision: String(applications.list().revision),
      },
    ],
  });
  assert.deepEqual(
    (
      exported.package.resources[0].definition.handler as {
        optional?: string[];
      }
    ).optional,
    ['factor'],
  );
  const tighten = { ...change(), version: '1.1.0' };
  await assert.rejects(marketplace.preview({ package: tighten }), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  const major = await marketplace.preview({
    package: { ...tighten, version: '2.0.0' },
  });
  assert.deepEqual(
    (major.actions[0] as { changedInputs?: string[] }).changedInputs,
    [name],
  );
  assert.deepEqual(await full(name, { units: 4 }), { result: 4 });
  assert.deepEqual(await compact(name, { units: 4, factor: 0 }), { result: 0 });
  await assert.rejects(tools.invoke(name, { factor: 2 }), {
    code: 'INVALID_ARGUMENT',
  });
  const read = applications.readOperations({ id, name });
  assert.ok('current' in read && read.current);
  assert.deepEqual(
    await applications.trialOperation(
      {
        id,
        revision: read.revision,
        operation: read.current,
        input: { units: 5 },
      },
      fixtureExecute,
    ),
    { revision: read.revision, result: 5 },
  );
  const migrated = {
    ...pack,
    resources: [{ ...resource, id: 'subtotal' }],
    version: '1.1.0',
  };
  await assert.rejects(marketplace.preview({ package: migrated }), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  migrated.version = '2.0.0';
  const { compare } = await import('../src/marketplace/distribution.ts');
  assert.throws(
    () =>
      compare(
        parsePackage(updated),
        parsePackage({ ...migrated, version: '1.1.0' }),
      ),
    { code: 'APPLICATION_INCOMPATIBLE' },
  );
  const target = { package: migrated };
  const plan = await marketplace.preview(target);
  assert.deepEqual(
    (plan.actions[0] as { removedTools?: string[] }).removedTools,
    [name],
  );
  await applications.changeOperation({
    action: 'save',
    id,
    revision: read.revision,
    operation: { ...read.current, title: 'Local' },
  });
  await assert.rejects(marketplace.install({ target, review: plan.review }), {
    code: 'APPLICATION_CONFLICT',
  });
  await assert.rejects(install(migrated), {
    code: 'APPLICATION_MERGE_REQUIRED',
  });
  await install(migrated, { [name]: null });
  assert.ok(
    !(await openApplications(db, 'empty')).operations().entries.has(name),
  );
  await assert.rejects(tools.invoke(name, { units: 5 }), {
    code: 'TOOL_NOT_FOUND',
  });
  assert.deepEqual(await full('app__order_math__subtotal', { units: 3 }), {
    result: 6,
  });
});

test('removing the last computation keeps reviewed local code until reset without losing its package', async (t) => {
  const { applications, marketplace, db } = await fixture(t);
  const pack = computationPack(1),
    id = pack.name,
    name = 'app__order_math__total';
  const target = { package: pack };
  await marketplace.install({
    target,
    review: (await marketplace.preview(target)).review,
  });
  const read = applications.readOperations({ id, name });
  assert.ok('current' in read && read.current);
  const operation = { ...read.current, title: 'Keep this total' };
  await applications.changeOperation({
    id,
    action: 'save',
    operation,
    revision: read.revision,
  });
  const incoming = {
    ...pack,
    version: '2.0.0',
    resources: [
      {
        kind: 'skill',
        id: 'guide',
        definition: {
          id: 'instance-quote',
          description: 'Calculate',
          content: 'Use integer cents.',
        },
      },
    ],
  };
  const conflict = await marketplace.preview({ package: incoming });
  assert.deepEqual(
    (conflict.actions[0] as { conflicts?: string[] }).conflicts,
    [name],
  );
  const resolved = {
    package: incoming,
    mergedOperations: { [name]: operation },
  };
  const plan = await marketplace.preview(resolved);
  assert.ok(!('removedTools' in plan.actions[0]));
  await marketplace.install({ target: resolved, review: plan.review });
  const reopened = await openApplications(db, 'empty');
  assert.equal(
    reopened.operations().entries.get(name)?.operation.title,
    operation.title,
  );
  await reopened.changeOperation({
    id,
    action: 'reset',
    name,
    revision: reopened.list().revision,
  });
  assert.equal(reopened.list().computationPackages.length, 0);
  assert.ok(
    !(await openApplications(db, 'empty')).operations().entries.has(name),
  );
  assert.equal(
    (await marketplace.read({ name: id })).installed?.pack.version,
    '2.0.0',
  );
});
