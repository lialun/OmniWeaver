import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { openApplications } from '../src/applications/catalog.ts';
import { createApplicationUpdates } from '../src/applications/updates.ts';
import { readBundled, installedPolicy } from '../src/applications/packages.ts';
import { createPolicies } from '../src/policies/service.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { setup } from './helpers.ts';

const id = 'topics';
const name = 'topics__total';
const operation = {
  name,
  title: 'Total',
  description: 'Calculate total',
  group: 'topics' as const,
  handler: {
    kind: 'compute' as const,
    input: { units: 'integer' as const },
    code: 'export default ({input}:import("@omniweaver/operation").Input)=>Number(input.units)*3',
  },
};
async function fixture(t: TestContext) {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  const build = (applications: typeof apps) =>
    createPlatformTools({
      applications,
      operationExecutor: fixtureExecute,
    } as PlatformServices);
  const tools = build(apps);
  const candidate = await readBundled(id);
  candidate.manifest.version = '8.0.0';
  const updates = createApplicationUpdates(
    db,
    apps,
    settingsStore,
    createPolicies(settingsStore, fixtureExecute, (k) =>
      installedPolicy(db, k),
    ),
    async () => structuredClone(candidate),
  );
  return { apps, tools, db, build, candidate, updates };
}

test('local application operation trial, concurrent edits and reset preserve exactly one current copy', async (t) => {
  const { apps, tools, db, build } = await fixture(t);
  const revision = apps.list().revision;
  assert.deepEqual(
    await tools.invoke('platform_operations_trial', {
      id,
      revision,
      operation,
      input: { units: 7 },
    }),
    { revision, result: 21 },
  );
  assert.equal(apps.list().revision, revision);
  await assert.rejects(tools.invoke(name, { units: 7 }), {
    code: 'TOOL_NOT_FOUND',
  });
  const args = { id, revision, operation, action: 'save' };
  const results = await Promise.allSettled([
    tools.invoke('platform_operations_change', args),
    tools.invoke('platform_operations_change', args),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(
    results.filter(
      (r) =>
        r.status === 'rejected' && r.reason.code === 'APPLICATION_CONFLICT',
    ).length,
    1,
  );
  assert.deepEqual(await tools.invoke(name, { units: 7 }), { result: 21 });
  const reopened = await openApplications(db);
  assert.deepEqual(await build(reopened).invoke(name, { units: 7 }), {
    result: 21,
  });
  const latest = {
    ...operation,
    handler: {
      ...operation.handler,
      code: operation.handler.code.replace('*3', '*9'),
    },
  };
  await tools.invoke('platform_operations_change', {
    ...args,
    revision: revision + 1,
    operation: latest,
  });
  assert.deepEqual(await tools.invoke(name, { units: 7 }), { result: 63 });
  const read = (await tools.invoke('platform_operations_get', {
    id,
    name,
  })) as { revision: number; original: unknown; current: unknown };
  assert.equal(read.original, null);
  assert.deepEqual(read.current, latest);
  await assert.rejects(
    reopened.changeOperation({
      id,
      action: 'reset',
      name,
      revision: revision + 1,
    }),
    { code: 'APPLICATION_CONFLICT' },
  );
  await tools.invoke('platform_operations_change', {
    id,
    action: 'reset',
    name,
    revision: read.revision,
  });
  await assert.rejects(tools.invoke(name, { units: 7 }), {
    code: 'TOOL_NOT_FOUND',
  });
  const [row] = (
    await db.query('SELECT operation_overrides FROM application_installation')
  ).rows;
  assert.deepEqual(row.operation_overrides, {});
});

test('upgrade keeps unique local operations and requires a reviewed resolution for concurrent official changes', async (t) => {
  const { apps, tools, candidate, updates, db, build } = await fixture(t);
  const save = (operation: unknown) =>
    apps.changeOperation({
      id,
      action: 'save',
      revision: apps.list().revision,
      operation,
    });
  await save(operation);
  const listing = candidate.manifest.operations!.find(
    (o) => o.name === 'topics_list',
  )!;
  const local = { ...listing, title: 'Mine' };
  await save(local);
  listing.title = 'Upstream';
  const plan = await updates.inspect(id);
  assert.equal(plan.customizedOperations.filter((c) => c.conflict).length, 1);
  const input = { id, review: plan.review, revision: plan.revision };
  await assert.rejects(updates.upgrade(input), {
    code: 'APPLICATION_MERGE_REQUIRED',
  });
  assert.equal(apps.list().revision, plan.revision);
  await assert.rejects(
    updates.upgrade({ ...input, mergedOperations: { topics_list: operation } }),
    { code: 'APPLICATION_INCOMPATIBLE' },
  );
  const merged = { ...local, title: 'Merged' };
  await updates.upgrade({
    ...input,
    mergedOperations: { topics_list: merged },
  });
  assert.equal(
    tools.entries().find((x) => x.name === 'topics_list')?.title,
    'Merged',
  );
  const restored = await openApplications(db);
  assert.deepEqual(await build(restored).invoke(name, { units: 7 }), {
    result: 21,
  });
  await restored.changeOperation({
    id,
    name: 'topics_list',
    action: 'reset',
    revision: restored.list().revision,
  });
  assert.equal(
    build(restored)
      .entries()
      .find((x) => x.name === 'topics_list')?.title,
    'Upstream',
  );
});

test('local tools cannot be used to bypass native binding permissions or publish invalid code', async (t) => {
  const { apps, tools } = await fixture(t);
  const revision = apps.list().revision;
  const save = (operation: unknown) =>
    tools.invoke('platform_operations_change', {
      id,
      action: 'save',
      revision,
      operation,
    });
  for (const invalid of [
    { ...operation, name: 'topics_delete' },
    {
      ...operation,
      handler: {
        kind: 'project',
        key: 'topics_delete',
        code: operation.handler.code,
      },
    },
    { ...operation, handler: { kind: 'binding', key: 'sources_delete' } },
    {
      ...operation,
      handler: { ...operation.handler, code: 'export default () => ;' },
    },
  ])
    await assert.rejects(save(invalid));
  await assert.rejects(
    tools.invoke(
      'platform_operations_change',
      { id, action: 'save', revision, operation },
      { taskRun: {} as never },
    ),
    { code: 'TASK_TOOL_DENIED' },
  );
  assert.equal(apps.list().revision, revision);
});

test('a pre-operations installation never borrows public metadata from an unreviewed release', async (t) => {
  const { db, apps } = await fixture(t);
  const old = await readBundled(id);
  delete old.manifest.operations;
  await db.query(
    'UPDATE application_packages SET manifest=$1::jsonb WHERE id=$2',
    [JSON.stringify(old.manifest), id],
  );
  const candidate = await readBundled(id);
  candidate.manifest.version = '6.0.0';
  const op = candidate.manifest.operations!.find(
    (x) => x.name === 'topics_list',
  )!;
  op.title = 'New release only';
  const legacy = await openApplications(
    db,
    'default',
    undefined,
    async (key) => (key === id ? candidate : readBundled(key)),
  );
  const registry = createPlatformTools({
    applications: legacy,
  } as PlatformServices);
  const title = () =>
    registry.entries().find((x) => x.name === 'topics_list')?.title;
  assert.equal(title(), 'List workbench topics');
  assert.equal(legacy.readOperations({ id }).editable, false);
  await legacy.change({
    id,
    action: 'disable',
    revision: apps.list().revision,
  });
  assert.equal(title(), undefined);
  await legacy.change({
    id,
    action: 'enable',
    revision: legacy.list().revision,
  });
  assert.equal(title(), 'List workbench topics');
  await legacy.publish(candidate, legacy.list().revision, async () => {});
  assert.equal(title(), op.title);
  assert.equal(legacy.readOperations({ id }).editable, true);
  const removed = structuredClone(candidate);
  removed.manifest.version = '6.1.0';
  removed.manifest.operations = removed.manifest.operations!.filter(
    (x) => x.name !== 'topics_list',
  );
  await legacy.publish(removed, legacy.list().revision, async () => {});
  assert.equal(title(), undefined);
  await assert.rejects(registry.invoke('topics_list', {}), {
    code: 'TOOL_NOT_FOUND',
  });
});

test('release write preparation sees only present display fields, dry runs never write, and an upgrade retains local behavior', async (t) => {
  const { db, apps, candidate, updates } = await fixture(t);
  const { createTopicService } = await import('../src/topics/service.ts');
  const topics = createTopicService(db, apps);
  const observed: unknown[] = [];
  const tools = createPlatformTools({
    applications: apps,
    topics,
    operationExecutor: async (args) => {
      observed.push(args.input);
      return fixtureExecute(args);
    },
  } as PlatformServices);
  const op = candidate.manifest.operations!.find(
    (x) => x.name === 'topics_save',
  )!;
  if (op.handler.kind !== 'binding') throw Error();
  const code =
    'export default function run({input}:import("@omniweaver/operation").Input){ return {name:"Team: "+input.name} }';
  op.handler.prepare = code;
  const input = {
    definition: { name: 'Orders', objective: 'fixture private objective' },
  };
  const trial = await tools.invoke('platform_operations_trial', {
    id,
    revision: 1,
    operation: op,
    input,
  });
  assert.deepEqual(trial, {
    revision: 1,
    result: { name: 'Team: Orders' },
    skipped: false,
  });
  assert.equal((await topics.list()).length, 0);
  const plan = await updates.inspect(id);
  assert.ok(plan.operationChanges.changed.includes(op.name));
  await updates.upgrade({ id, revision: plan.revision, review: plan.review });
  const saved = (await tools.invoke(op.name, input)) as {
    topic: { id: string; name: string; revision: number };
  };
  assert.equal(saved.topic.name, 'Team: Orders');
  assert.equal(input.definition.name, 'Orders');
  assert.equal(
    (await topics.get(saved.topic.id)).objective,
    input.definition.objective,
  );
  const local = structuredClone(op);
  if (local.handler.kind !== 'binding') throw Error();
  local.handler.prepare = code.replace('Team: ', 'Local: ');
  await apps.changeOperation({
    id,
    action: 'save',
    revision: 2,
    operation: local,
  });
  const edit = {
    id: saved.topic.id,
    revision: saved.topic.revision,
    definition: input.definition,
  };
  await tools.invoke(op.name, edit);
  assert.equal((await topics.get(saved.topic.id)).name, 'Local: Orders');
  await assert.rejects(tools.invoke(op.name, edit), {
    code: 'TOPIC_REVISION_CONFLICT',
  });
  assert.equal((await topics.list()).length, 1);
  assert.ok(observed.length >= 4);
  for (const payload of observed)
    assert.deepEqual(payload, { input: { name: 'Orders' } });
  candidate.manifest.version = '8.0.1';
  const next = await updates.inspect(id);
  await updates.upgrade({ id, revision: next.revision, review: next.review });
  const reopened = await openApplications(db);
  const restored = createPlatformTools({
    applications: reopened,
    topics,
    operationExecutor: fixtureExecute,
  } as PlatformServices);
  const second = (await restored.invoke(op.name, input)) as {
    topic: { name: string };
  };
  assert.equal(second.topic.name, 'Local: Orders');
});

test('preparation cannot redirect a write, add an omitted field or publish after a concurrent reset', async (t) => {
  const { apps, candidate, db } = await fixture(t);
  const { createTopicService } = await import('../src/topics/service.ts');
  const topics = createTopicService(db, apps);
  const op = candidate.manifest.operations!.find(
    (x) => x.name === 'topics_save',
  )!;
  if (op.handler.kind !== 'binding') throw Error();
  let reset = false;
  const tools = createPlatformTools({
    applications: apps,
    topics,
    operationExecutor: async (args) => {
      if (reset)
        await apps.changeOperation({
          id,
          action: 'reset',
          revision: apps.list().revision,
          name: op.name,
        });
      return fixtureExecute(args);
    },
  } as PlatformServices);
  for (const patch of [
    { id: 'other' },
    { revision: 5 },
    { objective: 'injected' },
    { name: ' ' },
    { name: 'x'.repeat(121) },
    { name: 1 },
  ]) {
    op.handler.prepare = 'export default ()=>(' + JSON.stringify(patch) + ')';
    await apps.changeOperation({
      id,
      action: 'save',
      revision: apps.list().revision,
      operation: op,
    });
    await assert.rejects(
      tools.invoke(op.name, { definition: { name: 'Draft' } }),
      { code: 'TOOL_OUTPUT_INVALID' },
    );
  }
  reset = true;
  op.handler.prepare = 'export default ()=>({name:"Approved"})';
  await apps.changeOperation({
    id,
    action: 'save',
    revision: apps.list().revision,
    operation: op,
  });
  await assert.rejects(
    tools.invoke(op.name, { definition: { name: 'Draft' } }),
    { code: 'APPLICATION_CONFLICT' },
  );
  assert.deepEqual(await topics.list(), []);
  const removed = candidate.manifest.operations!.find(
    (x) => x.name === 'topics_delete',
  )!;
  await assert.rejects(
    apps.changeOperation({
      id,
      action: 'save',
      revision: apps.list().revision,
      operation: {
        ...removed,
        handler: { ...removed.handler, prepare: op.handler.prepare },
      },
    }),
    { code: 'APPLICATION_MANIFEST_INVALID' },
  );
});

test('all preparation grants isolate the selected text and do not send configuration, identities, code or omitted defaults to the guest', async () => {
  const { prepareWrite } = await import('../src/applications/operations.ts');
  const cases = [
    ['topics_save', 'definition', 'name'],
    ['tasks_save', 'definition', 'description'],
    ['sources_create', '', 'name'],
    ['sources_update', 'patch', 'description'],
    ['report_endpoints_save', '', 'description'],
    ['research_tasks_save', 'input', 'name'],
    ['research_tasks_save', 'patch', 'name'],
    ['auth_connections_rename', '', 'label'],
  ] as const;
  const code =
    'export default function rename({input}:import("@omniweaver/operation").Input){return {[Object.keys(input)[0]]:"updated"}}';
  for (const [key, path, field] of cases) {
    const payload = {
      code: 'fixture-code',
      url: 'https://fixture.invalid',
      enabled: true,
      secret: 'fixture-secret',
      connectionId: 'fixture-id',
      config: { key: 'fixture-value' },
    };
    const body = { ...payload, [field]: 'before' };
    const input = path ? { id: 'fixture-parent', [path]: body } : body;
    const original = structuredClone(input);
    const out = await prepareWrite(
      async (args) => {
        assert.deepEqual(args.input, { input: { [field]: 'before' } });
        return fixtureExecute(args);
      },
      key,
      code,
      input,
    );
    assert.deepEqual(input, original);
    const expected = { ...body, [field]: 'updated' };
    assert.deepEqual(
      out.request,
      path ? { id: 'fixture-parent', [path]: expected } : expected,
    );
    const skip = await prepareWrite(
      async () => {
        throw Error('unexpected execution');
      },
      key,
      code,
      path ? { [path]: payload } : payload,
    );
    assert.equal(skip.skipped, true);
  }
});

test('write variants are named app operations with live MCP metadata, composed preparation and original revision enforcement', async (t) => {
  const { db, apps, candidate } = await fixture(t);
  const { createTopicService } = await import('../src/topics/service.ts');
  const { createOmniMcpServer } = await import('../src/ai/mcp/server.ts');
  const { defaultSkillsRoot } = await import('../src/ai/context.ts');
  const { Client, InMemoryTransport } =
    await import('@modelcontextprotocol/client');
  const topics = createTopicService(db, apps);
  const services = {
    applications: apps,
    topics,
    operationExecutor: fixtureExecute,
    skillsRoot: defaultSkillsRoot,
    docsRoot: '/unavailable',
  } as PlatformServices;
  const tools = createPlatformTools(services);
  const server = createOmniMcpServer(services, tools);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'write-fixture', version: '1' });
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const target = 'topics_save',
    alias = 'topics__team';
  const parent = candidate.manifest.operations!.find((o) => o.name === target)!;
  if (parent.handler.kind !== 'binding') throw Error();
  parent.handler.prepare =
    'export default ({input}:import("@omniweaver/operation").Input)=>({name:String(input.name)+"!"})';
  const variant = {
    name: alias,
    title: 'Team topic',
    description: 'Save a team topic',
    group: 'topics',
    handler: {
      kind: 'variant',
      key: target,
      code: 'export default ({input}:import("@omniweaver/operation").Input)=>({name:"Team "+input.name})',
    },
  };
  const save = (operation: unknown) =>
    apps.changeOperation({
      id,
      revision: apps.list().revision,
      action: 'save',
      operation,
    });
  await save(parent);
  const input = { definition: { name: 'Sales' } };
  const trial = await tools.invoke('platform_operations_trial', {
    id,
    revision: 2,
    operation: variant,
    input,
  });
  assert.deepEqual(trial, {
    revision: 2,
    result: { name: 'Team Sales!' },
    skipped: false,
    target,
  });
  assert.equal((await topics.list()).length, 0);
  for (const invalid of [
    { ...variant, direct: true },
    ...['topics_delete', 'auth_connections_rename', alias].map((key) => ({
      ...variant,
      handler: { ...variant.handler, key },
    })),
  ])
    await assert.rejects(save(invalid), {
      code: 'APPLICATION_MANIFEST_INVALID',
    });
  await save(variant);
  const entries = (await client.listTools()).tools;
  const entry = entries.find((item) => item.name === alias)!;
  assert.equal(entry.annotations?.readOnlyHint, false);
  assert.equal(entry.annotations?.idempotentHint, false);
  assert.match(entry.description!, /topics_save/);
  assert.deepEqual(
    entry.inputSchema,
    entries.find((item) => item.name === target)!.inputSchema,
  );
  await assert.rejects(tools.invoke(alias, input, { taskRun: {} as never }), {
    code: 'TASK_TOOL_DENIED',
  });
  const result = await client.callTool({ name: alias, arguments: input });
  const row = (
    result.structuredContent as {
      topic: { id: string; name: string; revision: number };
    }
  ).topic;
  assert.equal(row.name, 'Team Sales!');
  const edit = { ...input, id: row.id, revision: row.revision };
  await tools.invoke(alias, edit);
  await assert.rejects(tools.invoke(alias, edit), {
    code: 'TOPIC_REVISION_CONFLICT',
  });
  assert.equal((await topics.list()).length, 1);
  await apps.changeOperation({ action: 'reset', id, revision: 3, name: alias });
  assert.ok(
    !(await client.listTools()).tools.some((item) => item.name === alias),
  );
  const ordinary = (await tools.invoke(target, input)) as {
    topic: { name: string };
  };
  assert.equal(ordinary.topic.name, 'Sales!');
});

test('an upgrade or a local edit cannot silently give a computation a write effect or reroute an existing write', async (t) => {
  const { apps, candidate, updates } = await fixture(t);
  const variant = {
    ...operation,
    handler: {
      kind: 'variant' as const,
      key: 'topics_save',
      code: 'export default ()=>({name:"Sample"})',
    },
  };
  const save = (op: unknown) =>
    apps.changeOperation({
      id,
      revision: apps.list().revision,
      action: 'save',
      operation: op,
    });
  await save(operation);
  await assert.rejects(save(variant), { code: 'APPLICATION_INCOMPATIBLE' });
  candidate.manifest.operations!.push(variant);
  const plan = await updates.inspect(id);
  await assert.rejects(
    updates.upgrade({
      id,
      revision: plan.revision,
      review: plan.review,
      mergedOperations: { [name]: null },
    }),
    { code: 'APPLICATION_INCOMPATIBLE' },
  );
  assert.equal(apps.list().revision, 2);
  const { assertWriteTargets } =
    await import('../src/applications/operation-edits.ts');
  assert.throws(
    () =>
      assertWriteTargets(
        [variant],
        [
          {
            ...variant,
            handler: { ...variant.handler, key: 'sources_update' },
          },
        ],
      ),
    { code: 'APPLICATION_INCOMPATIBLE' },
  );
});

test('full MCP and compact MCP must not turn omitted fields into writable values through schema defaults', async (t) => {
  const { apps } = await fixture(t);
  const { createOmniMcpServer } = await import('../src/ai/mcp/server.ts');
  const { defaultSkillsRoot } = await import('../src/ai/context.ts');
  const { Client, InMemoryTransport } =
    await import('@modelcontextprotocol/client');
  let writes = 0;
  const services = {
    applications: apps,
    operationExecutor: fixtureExecute,
    skillsRoot: defaultSkillsRoot,
    docsRoot: '/unavailable',
    tasks: {
      save: async () => {
        writes++;
        return { taskId: '11111111-1111-4111-8111-111111111111', revision: 1 };
      },
    },
  } as unknown as PlatformServices;
  const op = (await readBundled('workflows')).manifest.operations!.find(
    (o) => o.name === 'tasks_save',
  )!;
  if (op.handler.kind !== 'binding') throw Error();
  op.handler.prepare = 'export default ()=>({description:"Injected"})';
  await apps.changeOperation({
    action: 'save',
    id: 'workflows',
    revision: 1,
    operation: op,
  });
  const input = {
    definition: {
      name: 'Only a name',
      nodes: [{ id: 'run', name: 'Run', code: 'export default ()=>1' }],
    },
  };
  const tools = createPlatformTools(services);
  await assert.rejects(tools.invoke(op.name, input), {
    code: 'TOOL_OUTPUT_INVALID',
  });
  for (const compact of [true, false]) {
    const server = createOmniMcpServer(
      services,
      tools,
      undefined,
      undefined,
      compact,
    );
    const client = new Client({ name: 'default-fixture', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    t.after(async () => {
      await client.close();
      await server.close();
    });
    const response = await client.callTool(
      compact
        ? { name: 'platform_tool_call', arguments: { name: op.name, input } }
        : { name: op.name, arguments: input },
    );
    assert.equal(
      writes,
      0,
      'a missing description must stay missing, compact=' + compact,
    );
    assert.ok(response.isError);
  }
});

test('a read form pins both its operation and the projected query, checks the source and rejects in-flight withdrawal', async (t) => {
  const { readAction } =
    await import('../src/applications/operation-actions.ts');
  const { apps } = await fixture(t);
  const id = 'collection',
    name = 'collection__recent';
  const sourceId = '11111111-1111-4111-8111-111111111111';
  const action = {
    name,
    title: 'Recent runs',
    group: 'sources',
    description: 'Count recent runs',
    entry: { target: 'source', when: 'failed' },
    handler: {
      kind: 'project',
      key: 'runs_list',
      code: "export default ({result}:import('@omniweaver/operation').Input)=>(result as {items:unknown[]}).items.length",
    },
  };
  const save = (operation: unknown) =>
    apps.changeOperation({
      action: 'save',
      revision: apps.list().revision,
      id,
      operation,
    });
  await save(action);
  const reads: string[] = [];
  const tools = createPlatformTools({
    applications: apps,
    sources: {
      runs: async (key: string) => {
        reads.push(key);
        return [];
      },
    },
    operationExecutor: fixtureExecute,
  } as unknown as PlatformServices);
  const current = () => readAction(apps, tools, name);
  const first = apps
    .list()
    .operationEntries.find((item) => item.name === name)!;
  assert.equal(first.when, 'failed');
  assert.equal(current().describe().release, first.release);
  await assert.rejects(
    current().run({ input: { sourceId }, release: 'wrong' }),
    { code: 'APPLICATION_CONFLICT' },
  );
  await assert.rejects(current().run({ input: {}, release: first.release }), {
    code: 'INVALID_ARGUMENT',
  });
  assert.deepEqual(reads, []);
  assert.deepEqual(
    await current().run({ input: { sourceId }, release: first.release }),
    { result: 0 },
  );
  assert.deepEqual(reads, [sourceId]);
  const parent = (await readBundled(id)).manifest.operations!.find(
    (op) => op.name === 'runs_list',
  )!;
  await save({ ...parent, handler: { ...parent.handler, defaultLimit: 3 } });
  const second = current().describe();
  assert.notEqual(second.release, first.release);
  await assert.rejects(
    current().run({ input: { sourceId }, release: first.release }),
    { code: 'APPLICATION_CONFLICT' },
  );
  assert.deepEqual(reads, [sourceId]);
  const pending = readAction(
    apps,
    {
      ...tools,
      invoke: async () => {
        await apps.changeOperation({
          id,
          action: 'reset',
          name,
          revision: apps.list().revision,
        });
        return { result: 'obsolete' };
      },
    },
    name,
  );
  await assert.rejects(
    pending.run({ release: second.release, input: { sourceId } }),
    { code: 'APPLICATION_CONFLICT' },
  );
  assert.throws(current, { code: 'APPLICATION_DISABLED' });
  assert.ok(!apps.list().operationEntries.some((op) => op.name === name));
});

test('only read-only operations can supply page shortcuts and labels must reference existing inputs', async (t) => {
  const { apps, candidate } = await fixture(t);
  const change = (operation: unknown) =>
    apps.changeOperation({
      id,
      action: 'save',
      revision: apps.list().revision,
      operation,
    });
  const entry = { target: 'workspace' };
  const write = candidate.manifest.operations!.find(
    (op) => op.name === 'topics_save',
  )!;
  for (const invalid of [
    { ...operation, fieldTitles: { unknown: 'Missing' } },
    { ...operation, entry: { target: 'source' } },
    { ...operation, entry: { target: 'workspace', when: 'failed' } },
    { ...write, entry },
    {
      ...operation,
      entry,
      handler: {
        kind: 'variant',
        key: 'topics_save',
        code: 'export default ()=>({name:"unexpected"})',
      },
    },
    {
      ...operation,
      entry: { target: 'source' },
      handler: {
        kind: 'project',
        key: 'topics_list',
        code: 'export default ()=>1',
      },
    },
  ])
    await assert.rejects(change(invalid), {
      code: 'APPLICATION_MANIFEST_INVALID',
    });
  await change({ ...operation, fieldTitles: { units: 'Units' }, entry });
  const { readAction } =
    await import('../src/applications/operation-actions.ts');
  const tools = createPlatformTools({
    applications: apps,
    operationExecutor: fixtureExecute,
  } as PlatformServices);
  const actual = readAction(apps, tools, name).describe();
  assert.equal(
    (actual.inputSchema as { properties: { units: { title: string } } })
      .properties.units.title,
    'Units',
  );
  assert.throws(() => readAction(apps, tools, 'topics_save'), {
    code: 'APPLICATION_DISABLED',
  });
  assert.throws(() => readAction(apps, tools, 'platform_applications_change'), {
    code: 'APPLICATION_DISABLED',
  });
});

test('the collection package reports completed runs only and no logs, errors or item bodies reach its computation', async (t) => {
  const { apps } = await fixture(t);
  const name = 'collection__run_summary',
    sourceId = '11111111-1111-4111-8111-111111111111';
  let states = ['succeeded', 'running', 'failed', 'succeeded', 'interrupted'];
  const seen: unknown[] = [];
  const registry = createPlatformTools({
    applications: apps,
    sources: {
      runs: async () =>
        states.map((status) => ({
          status,
          logs: 'fixture-private'.repeat(10000),
          error: 'sensitive fixture',
        })),
    },
    operationExecutor: async (
      options: Parameters<typeof fixtureExecute>[0],
    ) => {
      seen.push(options.input);
      return fixtureExecute(options);
    },
  } as unknown as PlatformServices);
  const invoke = () => registry.invoke(name, { sourceId });
  assert.deepEqual(await invoke(), {
    result: {
      成功率: '50.0%',
      已结束: 4,
      成功: 2,
      失败: 1,
      中断: 1,
      进行中: 1,
    },
  });
  assert.deepEqual(seen[0], {
    input: { sourceId },
    result: { items: states.map((status) => ({ status })) },
  });
  states = ['running'];
  assert.equal(
    ((await invoke()) as { result: Record<string, unknown> }).result['成功率'],
    '暂无已结束的采集',
  );
  states = [];
  assert.deepEqual(await invoke(), { result: '没有符合条件的运行记录。' });
  const { operation } = apps.operations().entries.get(name)!;
  const trial = await apps.trialOperation(
    {
      id: 'collection',
      revision: apps.list().revision,
      operation,
      input: { sourceId },
      result: { items: [{ status: 'failed', logs: 'should not pass' }] },
    },
    async (args) => {
      seen.push(args.input);
      return fixtureExecute(args);
    },
  );
  assert.deepEqual(seen.at(-1), {
    input: { sourceId },
    result: { items: [{ status: 'failed' }] },
  });
  assert.equal((trial.result as Record<string, unknown>)['成功率'], '0.0%');
});

test('chat result presentation belongs to an active binding and its write variants only', async (t) => {
  const { apps } = await fixture(t);
  const name = 'workflows__team';
  const lookup = () => apps.operations().chatResults[name];
  const save = async (handler: unknown) =>
    apps.changeOperation({
      id: 'workflows',
      action: 'save',
      revision: apps.list().revision,
      operation: {
        name,
        title: 'Team',
        description: 'Team task',
        group: 'tasks',
        handler,
      },
    });
  await save({
    kind: 'compute',
    input: {},
    code: 'export default ()=>({taskId:"fake"})',
  });
  assert.equal(lookup(), undefined);
  await apps.changeOperation({
    action: 'reset',
    id: 'workflows',
    name,
    revision: apps.list().revision,
  });
  await save({
    kind: 'variant',
    key: 'tasks_save',
    code: 'export default ()=>({name:"Team"})',
  });
  assert.equal(lookup(), 'workflow');
  await apps.change({
    id: 'workflows',
    action: 'disable',
    revision: apps.list().revision,
  });
  assert.equal(lookup(), undefined);
});

test('application recovery messages and progress follow the active installation', async (t) => {
  const { apps, tools } = await fixture(t);
  const codes = async () =>
    (
      (await tools.invoke('platform_errors', {})) as {
        items: { code: string }[];
      }
    ).items.map((item) => item.code);
  const all = await codes();
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.includes('RESEARCH_REVISION_CONFLICT'));
  assert.equal(
    apps.operations().toolLabels.research_tasks_get.progress?.zh,
    '读取发现任务',
  );
  await apps.change({
    id: 'research',
    action: 'disable',
    revision: apps.list().revision,
  });
  assert.equal(apps.operations().toolLabels.research_tasks_get, undefined);
  assert.ok(!(await codes()).includes('RESEARCH_REVISION_CONFLICT'));
  assert.ok((await codes()).includes('APPLICATION_CONFLICT'));
});

test('an application cannot retain a source button for a removed tool', async () => {
  const { parseManifest } = await import('../src/applications/packages.ts');
  const { manifest } = await readBundled('repair');
  const operations = manifest.operations!.filter(
    (op) => op.name !== manifest.sourceAction!.operation,
  );
  assert.throws(() => parseManifest('repair', { ...manifest, operations }), {
    code: 'APPLICATION_MANIFEST_INVALID',
  });
  assert.doesNotThrow(() =>
    parseManifest('repair', { ...manifest, operations, sourceAction: null }),
  );
});
