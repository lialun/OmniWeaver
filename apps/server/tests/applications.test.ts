import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setup, testDatabase } from './helpers.ts';
import {
  openApplications,
  routeAvailable,
} from '../src/applications/catalog.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { readTextResource } from '../src/ai/resources.ts';

test('default install, dependency checks and explicit uninstall survive schema replay and restart', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  assert.ok(apps.list().items.every((item) => item.state === 'enabled'));
  await assert.rejects(
    apps.change({ id: 'collection', action: 'disable', revision: 1 }),
    { code: 'APPLICATION_DEPENDENCY' },
  );
  for (const id of [
    'chat', 'models', 'workflows',
    'accounts',
    'repair',
    'translation',
    'report',
    'research',
    'topics',
    'collection',
  ] as const)
    await apps.change({
      id,
      action: 'uninstall',
      revision: apps.list().revision,
    });
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const reopened = await openApplications(db);
  assert.deepEqual(reopened.list(), apps.list());
  assert.ok(reopened.list().items.every((item) => item.state === 'absent'));
});

test('upgrade with a source and topic retains identifiers, definitions and disabled source under empty preset', async (t) => {
  const db = await testDatabase();
  t.after(() => db.close());
  const schema = await readFile(
    new URL('../schema.sql', import.meta.url),
    'utf8',
  );
  await db.exec(
    schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS auth_drivers')),
  );
  const ids = [randomUUID(), randomUUID()];
  await db.query(
    "INSERT INTO sources(id,name,url,type,code,code_hash,interval_seconds) VALUES($1,'Fixture','https://example.org','custom','original','hash',600)",
    [ids[0]],
  );
  await db.query(
    "INSERT INTO topics(id,name,objective) VALUES ($1,'Original','retained')",
    [ids[1]],
  );
  const inventory = () =>
    db.query(
      'SELECT s.id,s.code,s.enabled,t.id AS topic,t.objective FROM sources s CROSS JOIN topics t',
    );
  const before = await inventory();
  await db.exec(schema);
  const apps = await openApplications(db, 'empty');
  assert.ok(apps.enabled('collection') && apps.enabled('topics'));
  assert.deepEqual(await inventory(), before);
});

test('empty preset and live activation change the same registry, HTTP admission and raw resource reads', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db, 'empty');
  const services = { applications } as PlatformServices;
  const tools = createPlatformTools(services);
  const available = () => tools.entries().map((item) => item.name);
  for (const name of [
    'sources_list',
    'items_get',
    'topics_get',
    'research_search',
    'repairs_list',
    'report_endpoints_list',
    'tasks_save', 'settings_llm_set', 'conversations_list',
    'settings_translation_set',
  ])
    assert.ok(!available().includes(name));
  for (const name of [
    'tables_save',
    'services_call',
    'platform_applications_change',
  ])
    assert.ok(available().includes(name));
  const components = (await tools.invoke('platform_components', {})) as {
    components: { id: string; authoring: string[]; runtime: string[] }[];
  };
  assert.ok(
    !components.components.some((item) =>
      ['topics', 'content', 'automation'].includes(item.id),
    ),
  );
  assert.ok(
    components.components.every(
      (item) => ![...item.authoring, ...item.runtime].includes('topics_save'),
    ),
  );
  const sourceId = randomUUID();
  await assert.rejects(tools.invoke('sources_list', {}), {
    code: 'TOOL_NOT_FOUND',
  });
  await assert.rejects(
    tools.invoke('platform_tool_describe', { name: 'sources_get' }),
    { code: 'TOOL_NOT_FOUND' },
  );
  await assert.rejects(
    readTextResource(
      services,
      'omniweaver://sources/' + sourceId + '/code',
      tools,
    ),
    { code: 'TOOL_NOT_FOUND' },
  );
  await assert.rejects(
    applications.change({ id: 'repair', action: 'install', revision: 1 }),
    { code: 'APPLICATION_DEPENDENCY' },
  );
  await tools.invoke('platform_applications_change', {
    id: 'collection',
    action: 'install',
    revision: 1,
  });
  assert.ok(available().includes('sources_get'));
  assert.ok(routeAvailable(applications, '/api/sources/' + sourceId));
  assert.ok(
    !routeAvailable(applications, '/api/sources/' + sourceId + '/repair'),
  );
  await tools.invoke('platform_applications_change', {
    id: 'repair',
    action: 'install',
    revision: 2,
  });
  assert.ok(
    routeAvailable(applications, '/api/sources/' + sourceId + '/repair'),
  );
  assert.ok(available().includes('sources_repair'));
  await tools.invoke('platform_applications_change', {
    id: 'repair',
    action: 'disable',
    revision: 3,
  });
  await assert.rejects(tools.invoke('sources_repair', { id: sourceId }), {
    code: 'TOOL_NOT_FOUND',
  });
  assert.equal(tools.definitions(['sources_repair']).length, 0);
  assert.deepEqual(
    await tools.invoke('platform_applications_list', {}),
    (await openApplications(db)).list(),
  );
});

test('concurrent application updates commit only the reviewed snapshot', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  const results = await Promise.allSettled(
    (['topics', 'research'] as const).map((id) =>
      apps.change({ id, action: 'disable', revision: 1 }),
    ),
  );
  assert.equal(
    results.filter((result) => result.status === 'fulfilled').length,
    1,
  );
  assert.equal(
    results.find((result) => result.status === 'rejected')?.reason.code,
    'APPLICATION_CONFLICT',
  );
  assert.deepEqual(apps.list(), (await openApplications(db)).list());
});

test('disabled applications do no recovery or work until enabled, failed preparation is retryable', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const { applicationLifecycle } =
    await import('../src/applications/lifecycle.ts');
  const lifecycle = applicationLifecycle();
  const apps = await openApplications(db, 'empty', lifecycle);
  const events: string[] = [];
  lifecycle.recovery.set('collection', async () => {
    events.push('recover');
    if (events.length === 1) throw Error('not ready');
  });
  lifecycle.background.set('collection', () => {
    events.push('start');
    return () => {
      events.push('stop');
    };
  });
  assert.deepEqual(events, []);
  const install = { id: 'collection', action: 'install', revision: 1 } as const;
  await assert.rejects(apps.change(install), /not ready/);
  assert.equal(apps.enabled('collection'), false);
  await apps.change(install);
  await apps.change({ id: 'collection', action: 'disable', revision: 2 });
  await apps.change({ id: 'collection', action: 'enable', revision: 3 });
  await lifecycle.close();
  assert.deepEqual(events, [
    'recover',
    'recover',
    'start',
    'stop',
    'start',
    'stop',
  ]);
});

test('empty core reads chat, usage and ordinary workflow readiness without consulting business tables', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db, 'empty');
  const { createConversationStore } =
    await import('../src/persistence/conversation-store.ts');
  const { createAiUsageService } = await import('../src/ai/usage.ts');
  const { createTaskStore } = await import('../src/persistence/task-store.ts');
  const conversations = createConversationStore(db, undefined, () =>
    apps.enabled('repair'),
  );
  const usage = createAiUsageService(db, apps);
  const store = createTaskStore(db, undefined, undefined, () =>
    apps.enabled('topics'),
  );
  const chat = await conversations.create({
    kind: 'internal_chat',
    title: 'Test',
  });
  for (const table of [
    'sources',
    'source_repairs',
    'research_tasks',
    'collection_changes',
    'collection_priority_receipts',
    'collection_change_clock',
    'topics',
    'topic_tasks',
  ])
    await db.exec('ALTER TABLE ' + table + ' RENAME TO detached_' + table);
  assert.equal(
    (await conversations.list({ limit: 10, offset: 0, query: 'Test' }))[0]?.id,
    chat.id,
  );
  assert.ok(await conversations.get(chat.id, 10, 0));
  await usage.summary({ groupBy: 'task' });
  await usage.summary({ groupBy: 'source' });
  assert.deepEqual(await store.due(true, false), []);
  await store.pruneChanges(false);
  const { createTaskService } = await import('../src/tasks/service.ts');
  const { createLlmSettings } = await import('../src/ai/llm/settings.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { createSettingsStore } =
    await import('../src/persistence/settings.ts');
  const llm = {
    chat: async () => {
      throw Error('should not call model');
    },
  };
  const tasks = createTaskService({
    store,
    llm,
    execute: fixtureExecute,
    settings: createLlmSettings(
      createSettingsStore(db, {
        apiToken: 'isolated-test-application-catalog',
      }),
      llm,
    ),
    collectionEnabled: () => false,
    tools: () =>
      createPlatformTools({ applications: apps } as PlatformServices),
  });
  try {
    const saved = await tasks.save({
      name: 'Core only',
      enabled: false,
      nodes: [
        {
          id: 'first',
          name: 'Return input',
          code: 'export default async()=>42;',
        },
      ],
    });
    assert.equal((await tasks.list())[0].id, saved.taskId);
    const accepted = await tasks.start(saved.taskId, {
      revision: saved.revision,
      requestId: randomUUID(),
    });
    for (let i = 0; i < 200; i++) {
      const { run } = await tasks.getRun(accepted.runId);
      if (run.status !== 'running') {
        assert.equal(run.status, 'succeeded');
        assert.equal(run.steps[0].output, 42);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail('Core workflow did not finish');
  } finally {
    await tasks.close();
  }
});

test('installed policies load from PostgreSQL and survive restart instead of following a changed distribution', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { installedPolicy, newer } =
    await import('../src/applications/packages.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const apps = await openApplications(db);
  assert.equal(
    apps.list().items.find((a) => a.id === 'repair')!.installedVersion,
    '1.8.3',
  );
  assert.equal(newer('1.10.0', '1.9.9'), true);
  const original = await installedPolicy(db, 'repair');
  const changed = original.replace('>= 240', '>= 500');
  assert.notEqual(original, changed);
  await db.query(
    "UPDATE application_packages SET modules=jsonb_set(modules,'{repair}',to_jsonb($1::text)) WHERE id='repair'",
    [changed],
  );
  await openApplications(db);
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  const policy = await policies.get('repair');
  assert.equal(policy.code, changed);
  const decide = await policies.snapshot('repair');
  const facts = {
    sourceId: randomUUID(),
    sourceType: 'rss',
    failureCode: 'HTTP_FAILED',
    consecutiveFailures: 3,
    failingMinutes: 300,
  };
  assert.equal(await decide(facts), false);
  assert.equal(await decide({ ...facts, failingMinutes: 600 }), true);
  await apps.change({ id: 'repair', revision: 1, action: 'uninstall' });
  await assert.rejects(installedPolicy(db, 'repair'), {
    code: 'APPLICATION_MODULE_MISSING',
  });
  assert.equal(await decide(facts), false);
  const reopened = await openApplications(db);
  const removed = reopened.list().items.find((item) => item.id === 'repair')!;
  assert.equal(removed.state, 'absent');
  assert.equal(removed.installedVersion, null);
  await reopened.change({ id: 'repair', revision: 2, action: 'install' });
  assert.equal(await installedPolicy(db, 'repair'), changed);
});

test('customized release upgrades preserve local policy, reject stale merges and roll back atomic publication failure', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { installedPolicy } = await import('../src/applications/packages.ts');
  const { createApplicationUpdates } =
    await import('../src/applications/updates.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const first = await openApplications(db);
  await first.change({ id: 'repair', action: 'disable', revision: 1 });
  const incoming = await installedPolicy(db, 'repair');
  const original = incoming.replace('>= 240', '>= 120');
  await db.query(
    `UPDATE application_packages SET manifest=jsonb_set(manifest,'{version}','"0.9.0"'),
    modules=jsonb_set(modules,'{repair}',to_jsonb($1::text)) WHERE id='repair'`,
    [original],
  );
  const applications = await openApplications(db);
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  const updates = createApplicationUpdates(
    db,
    applications,
    settingsStore,
    policies,
  );
  const tools = createPlatformTools({
    applications,
    updates,
    policies,
  } as PlatformServices);
  const stale = await updates.inspect('repair');
  assert.equal(stale.available, true);
  const resource=await readTextResource({applications,updates,policies} as PlatformServices,'omniweaver://application-updates/repair/full',tools);
  assert.equal(JSON.parse(resource.content).review,stale.review);
  const current = original.replace('>= 120', '>= 360');
  const trial = {
    id: 'repair',
    code: current,
    sample: (await policies.get('repair')).sample,
  };
  const { hash } = await policies.preview(trial);
  await policies.change({
    action: 'save',
    trial,
    expectedRevision: null,
    expectedHash: hash,
  });
  await assert.rejects(
    updates.upgrade({ id: 'repair', revision: 2, review: stale.review }),
    { code: 'APPLICATION_CONFLICT' },
  );
  const plan = await updates.inspect('repair');
  assert.equal(plan.changes[0].original, original);
  assert.equal(plan.changes[0].current, current);
  assert.equal(plan.changes[0].incoming, incoming);
  const request = { id: 'repair', revision: 2, review: plan.review };
  await assert.rejects(updates.upgrade(request), {
    code: 'APPLICATION_MERGE_REQUIRED',
  });
  const merged = incoming.replace('>= 240', '>= 360');
  const reviewed = { ...request, merged: { repair: merged } };
  const write = settingsStore.writeInTransaction!;
  settingsStore.writeInTransaction = async (...args) => {
    await write(...args);
    throw Error('simulated interruption');
  };
  await assert.rejects(updates.upgrade(reviewed), /simulated interruption/);
  settingsStore.writeInTransaction = write;
  assert.equal((await updates.inspect('repair')).review, plan.review);
  assert.equal(applications.list().revision, 2);
  await tools.invoke('platform_applications_upgrade', reviewed);
  const after = await updates.inspect('repair');
  assert.equal(after.available, false);
  assert.equal(after.changes[0].original, incoming);
  assert.equal(after.changes[0].current, merged);
  assert.equal(after.changes[0].customized, true);
  assert.equal(applications.enabled('repair'), false);
  assert.deepEqual((await openApplications(db)).list(), applications.list());
});

test('missing installed package never adopts a newer distribution on restart or starts its dependents', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  await openApplications(db);
  await db.query("DELETE FROM application_packages WHERE id='collection'");
  const apps = await openApplications(db);
  assert.equal(apps.enabled('collection'), false);
  await assert.rejects(
    apps.change({
      id: 'collection',
      revision: apps.list().revision,
      action: 'uninstall',
    }),
    { code: 'APPLICATION_BASE_MISSING' },
  );
  assert.equal(apps.enabled('repair'), false);
  assert.equal(apps.enabled('topics'), true);
  assert.equal(
    apps.list().items.find((item) => item.id === 'collection')?.state,
    'unavailable',
  );
  assert.equal(
    (
      await db.query(
        "SELECT id FROM application_packages WHERE id='collection'",
      )
    ).rows.length,
    0,
  );
});

test('two prompt upgrades preserve customization, detect concurrent edits and retain exact installed defaults', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { installedPolicy, installedPrompt, readBundled } =
    await import('../src/applications/packages.ts');
  const { createApplicationUpdates } =
    await import('../src/applications/updates.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { createGuidanceService, loadGuidance } =
    await import('../src/ai/guidance.ts');
  const { readPrompt } = await import('../src/ai/context.ts');
  const guidance = createGuidanceService(settingsStore);
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  await openApplications(db);
  const old = 'Original topic criteria';
  await db.query(
    `UPDATE application_packages SET manifest=jsonb_set(jsonb_set(manifest,'{version}','"0.9.0"'),'{policies}','[]'),
    modules=jsonb_set(modules-'topics-page','{topic.md}',to_jsonb($1::text)) WHERE id='topics'`,
    [old],
  );
  const applications = await openApplications(db);
  const updates = createApplicationUpdates(
    db,
    applications,
    settingsStore,
    policies,
  );
  const stale = await updates.inspect('topics');
  assert.equal(stale.prompts[0].original, old);
  assert.equal(await readPrompt('topic', (id) => installedPrompt(db, id)), old);
  await guidance.change({
    action: 'save',
    definition: {
      id: 'topic',
      mode: 'append',
      description: 'Preferences',
      content: 'Keep local fields',
    },
    expectedRevision: null,
  });
  await assert.rejects(
    updates.upgrade({
      id: 'topics',
      revision: stale.revision,
      review: stale.review,
    }),
    { code: 'APPLICATION_CONFLICT' },
  );
  const plan = await updates.inspect('topics');
  assert.ok(plan.prompts[0].customized);
  assert.match(plan.prompts[0].current, /Keep local fields/);
  const merged = plan.prompts[0].incoming + '\nKeep local fields';
  await updates.upgrade({
    id: 'topics',
    revision: plan.revision,
    review: plan.review,
    merged: { 'topic.md': merged },
  });
  assert.equal(
    await readPrompt(
      'topic',
      (id) => installedPrompt(db, id),
      await loadGuidance(settingsStore),
    ),
    merged,
  );
  assert.match(await installedPolicy(db, 'topics-page'), /data-workspace-list/);
  const next = await updates.inspect('topics');
  assert.equal(next.prompts[0].original, plan.prompts[0].incoming);
  assert.equal(next.prompts[0].current, merged);
  assert.ok(next.prompts[0].customized);
  assert.equal(next.available, false);
  const bundle = await readBundled('topics');
  bundle.manifest.version = bundle.manifest.version.replace(/\d+$/, patch => String(Number(patch) + 1));
  bundle.modules['topic.md'] = 'New official topic guidance';
  const future = createApplicationUpdates(
    db,
    applications,
    settingsStore,
    policies,
    async () => bundle,
  );
  const second = await future.inspect('topics');
  assert.equal(second.available, true);
  assert.equal(second.prompts[0].current, merged);
  assert.equal(second.prompts[0].original, plan.prompts[0].incoming);
  const request = {
    id: 'topics',
    revision: second.revision,
    review: second.review,
  };
  await assert.rejects(future.upgrade(request), {
    code: 'APPLICATION_MERGE_REQUIRED',
  });
  const finalText = 'New official topic guidance with local fields';
  await future.upgrade({ ...request, merged: { 'topic.md': finalText } });
  const latest = await future.inspect('topics');
  assert.equal(latest.available, false);
  assert.equal(latest.prompts[0].current, finalText);
  assert.equal(
    await installedPrompt(db, 'topic'),
    'New official topic guidance',
  );
  assert.equal(
    await readPrompt(
      'topic',
      (id) => installedPrompt(db, id),
      await loadGuidance(settingsStore),
    ),
    finalText,
  );
});

test('collection persists failures independently and notifies an optional consumer after releasing the source lock', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const { createSourceService } = await import('../src/source/service.ts');
  const { createLockManager } = await import('../src/persistence/locks.ts');
  const locks = createLockManager();
  const input = {
    name: 'Broken fixture',
    url: 'https://fixture.example',
    type: 'custom',
    code: "export default async function():Promise<never>{throw Error('unavailable');}",
  };
  const source = await app.engine.saveSource(input);
  const standalone = createSourceService({ engine: app.engine, locks });
  const first = await standalone.run(source.id);
  assert.equal(first.status, 'failed');
  const notices: { id: string; runId: string; locked: boolean }[] = [];
  const observer = createSourceService({
    engine: app.engine,
    locks,
    onFailure: (id, run) => {
      notices.push({
        id,
        runId: run.id,
        locked: Boolean(locks.describe('source:' + id)),
      });
    },
  });
  const next = await observer.run(source.id);
  assert.deepEqual(notices, [{ id: source.id, runId: next.id, locked: false }]);
  assert.equal((await app.store.getRun(next.id))?.status, 'failed');
});

test('two concurrent authors cannot overwrite or delete a newer source definition', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const { createSourceService } = await import('../src/source/service.ts');
  const { createLockManager } = await import('../src/persistence/locks.ts');
  const sources = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
  });
  const tools = createPlatformTools({ sources } as PlatformServices);
  const source = await sources.create({
    name: 'Initial',
    type: 'custom',
    url: 'https://fixture.example',
    code: 'export default async()=>[];',
  });
  const input = { id: source.id, expectedUpdatedAt: source.updatedAt };
  await tools.invoke('sources_update', { ...input, patch: { name: 'New' } });
  await assert.rejects(
    tools.invoke('sources_update', { ...input, patch: { name: 'Old' } }),
    { code: 'SOURCE_REVISION_CONFLICT' },
  );
  await assert.rejects(tools.invoke('sources_delete', input), {
    code: 'SOURCE_REVISION_CONFLICT',
  });
  await assert.rejects(tools.invoke('sources_delete', { id: source.id }), {
    code: 'INVALID_ARGUMENT',
  });
  assert.equal((await sources.get(source.id))?.name, 'New');
});

test('missing distribution files leave installed defaults in PG and never prevent a bare platform starting', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const missing = async () => {
    throw Error('Unavailable release');
  };
  const original = await openApplications(db);
  const recovered = await openApplications(db, 'default', undefined, missing);
  assert.equal(recovered.enabled('repair'), true);
  assert.equal(
    recovered.list().items.find((item) => item.id === 'repair')
      ?.installedVersion,
    original.list().items.find((item) => item.id === 'repair')
      ?.installedVersion,
  );
  assert.equal(
    recovered.list().items.find((item) => item.id === 'repair')
      ?.availableVersion,
    null,
  );
  const empty = await setup();
  t.after(() => empty.db.close());
  const core = await openApplications(empty.db, 'empty', undefined, missing);
  assert.ok(core.list().items.every((item) => item.state === 'unavailable'));
  assert.ok(!core.enabled('collection'));
  assert.ok(
    (await openApplications(empty.db))
      .list()
      .items.every((item) => item.state === 'absent'),
  );
});

test('one visible entry can be removed without disabling its app or granting a new view', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db);
  const tools = createPlatformTools({ applications } as PlatformServices);
  const hide = {
    id: 'repair',
    view: 'chat.repairs',
    action: 'hide',
    revision: 1,
  };
  await tools.invoke('platform_applications_change', hide);
  assert.ok(tools.entries().some((entry) => entry.name === 'sources_repair'));
  const newer = await openApplications(db);
  const app = newer.list().items.find((item) => item.id === 'repair')!;
  assert.ok(app.views.includes('source.repair'));
  assert.equal(app.sourceAction?.operation,'sources_repair');
  assert.equal(app.sourceAction?.when,'failed');
  assert.deepEqual(app.hiddenViews, ['chat.repairs']);
  await assert.rejects(
    tools.invoke('platform_applications_change', { ...hide, action: 'show' }),
    { code: 'APPLICATION_CONFLICT' },
  );
  await assert.rejects(
    tools.invoke('platform_applications_change', {
      ...hide,
      revision: 2,
      view: 'source.list',
    }),
    { code: 'INVALID_ARGUMENT' },
  );
  await tools.invoke('platform_applications_change', {
    ...hide,
    revision: 2,
    action: 'show',
  });
  assert.ok(
    applications
      .list()
      .items.find((item) => item.id === 'repair')!
      .views.includes('chat.repairs'),
  );
});

test('installed method body, owner edits and stable metadata reach the same prompts and paged resources', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { loadGuidance, createGuidanceService } =
    await import('../src/ai/guidance.ts');
  const { operatorContext, defaultSkillsRoot, repairContext } =
    await import('../src/ai/context.ts');
  await openApplications(db);
  const id = 'method-repair-source';
  const body = '# Verified installed procedure\nCheck the sample header first.';
  await db.query(
    "UPDATE application_packages SET modules=jsonb_set(modules,'{method-repair-source.md}',to_jsonb($1::text)) WHERE id='repair'",
    [body],
  );
  await db.query(
    "UPDATE application_packages SET modules=jsonb_set(modules,'{method-repair-diagnosis.md}',to_jsonb($1::text)) WHERE id='repair'",
    ['Diagnosis from installed package'],
  );
  const apps = await openApplications(db);
  const services = {
    applications: apps,
    settings: settingsStore,
    skillsRoot: defaultSkillsRoot,
  } as PlatformServices;
  const tools = createPlatformTools(services);
  await createGuidanceService(settingsStore).change({
    action: 'save',
    definition: {
      id,
      description: 'Operator preference',
      content: 'Preserve owner labels',
    },
    expectedRevision: null,
  });
  const guidance = await loadGuidance(settingsStore, apps.methodBodies);
  const method = (await tools.invoke('settings_method_read', { id })) as {
    revision: string;
    original: string;
    effective: string;
  };
  assert.equal(method.original, body);
  assert.equal(method.effective, body + '\n\nPreserve owner labels');
  const file = await readTextResource(
    services,
    'omniweaver://skills/omniweaver-repair-source/SKILL.md',
    tools,
  );
  assert.match(file.content, /^---\nname: omniweaver-repair-source/);
  assert.ok(file.content.endsWith(method.effective));
  const context = await operatorContext(
    defaultSkillsRoot,
    undefined,
    guidance,
    apps,
  );
  assert.ok(
    context.skills
      .find((skill) => skill.id === 'omniweaver-repair-source')
      ?.content.endsWith(method.effective),
  );
  assert.ok(
    (
      await repairContext(defaultSkillsRoot, undefined, undefined, guidance)
    ).content.includes('Diagnosis from installed package'),
  );
  await apps.change({ id: 'repair', revision: 1, action: 'disable' });
  assert.ok(!(await apps.methodBodies())[id]);
  const visible = (await tools.invoke('settings_guidance_get', {})) as {
    methods: Record<string, unknown>;
    scenes: string[];
  };
  assert.ok(!(id in visible.methods));
  assert.ok(!visible.scenes.includes('repair'));
  assert.ok(visible.scenes.includes('chat'));
  for (const [name, input] of [
    ['settings_method_read', { id }],
    ['settings_prompt_read', { id: 'repair' }],
    ['settings_guidance_get', { id }],
    [
      'settings_guidance_change',
      {
        operation: { action: 'delete', id, expectedRevision: method.revision },
      },
    ],
  ] as const)
    await assert.rejects(tools.invoke(name, input), {
      code: 'APPLICATION_DISABLED',
    });
  await assert.rejects(
    readTextResource(services, 'omniweaver://guidance/' + id + '/full', tools),
    { code: 'APPLICATION_DISABLED' },
  );
  await assert.rejects(
    tools.invoke('skills_read', { id: 'omniweaver-repair-source' }),
    { code: 'SKILL_UNAVAILABLE' },
  );
});

test('installable source triage runs and shows both histories with the official repair application removed', async (t) => {
  const fixture = await setup();
  const apps = await openApplications(fixture.db);
  await apps.change({ id: 'repair', revision: 1, action: 'uninstall' });
  const { createSourceService } = await import('../src/source/service.ts');
  const { createTaskService } = await import('../src/tasks/service.ts');
  const { createTaskStore } = await import('../src/persistence/task-store.ts');
  const { createLockManager } = await import('../src/persistence/locks.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { createLlmSettings } = await import('../src/ai/llm/settings.ts');
  const sources = createSourceService({
    engine: fixture.engine,
    locks: createLockManager(),
  });
  const store = createTaskStore(fixture.db);
  const llm = {
    chat: async () => {
      throw Error('Unexpected model call');
    },
  };
  const tasks = createTaskService({
    store,
    llm,
    settings: createLlmSettings(fixture.settingsStore, llm),
    execute: fixtureExecute,
    tools: () => tools,
  });
  const tools = createPlatformTools({
    applications: apps,
    sources,
    tasks,
  } as PlatformServices);
  t.after(async () => {
    await tasks.close();
    await fixture.db.close();
  });
  const source = await sources.create({
    name: 'Sample',
    type: 'custom',
    url: 'https://example.invalid',
    code: "export default async function():Promise<never>{throw Error('test failure')}",
  });
  const payload = JSON.parse(
    await readFile(
      new URL(
        '../../../examples/source-triage.application.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const review = await tasks.reviewPackage({ package: payload });
  const installed = await tasks.installPackage({
    package: payload,
    review: review.review,
  });
  const { name, taskId } = installed;
  assert.ok(!tools.entries().some((item) => item.name === name));
  await tasks.changePublication({
    name,
    release: installed.release,
    action: 'resume',
  });
  const [manualOnly] = tasks.publications();
  assert.equal(manualOnly.trigger, 'source_failure');
  assert.equal(manualOnly.automatic, false);
  await tools.invoke('services_change', {
    name,
    release: manualOnly.release,
    action: 'enable_trigger',
  });
  await assert.rejects(
    tasks.changePublication({
      name,
      release: manualOnly.release,
      action: 'disable_trigger',
    }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const { release } = tasks.publications()[0];
  assert.equal((await store.publishedServices())[0].automatic, true);
  const manual = await tasks.callService(name, {
    release,
    input: { sourceId: source.id },
    requestId: randomUUID(),
    waitMs: 5000,
  });
  assert.equal(manual.status, 'succeeded');
  assert.equal((manual.output as { failed: number }).failed, 0);
  const failed = await sources.run(source.id);
  assert.equal(failed.status, 'failed');
  await tasks.tick(true);
  for (let n = 0; n < 150; n++) {
    const runs = await store.runs(taskId);
    if (runs.length === 2 && runs[0].status === 'succeeded') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const all = await tasks.serviceHistory({ name, release });
  assert.equal(all.items.length, 2);
  const scoped = await tasks.serviceHistory({
    name,
    release,
    sourceId: source.id,
  });
  assert.deepEqual(scoped, all);
  const last = (await store.getRun(scoped.items[0].runId))!;
  assert.equal(last.status, 'succeeded');
  assert.equal(last.trigger, 'source_failure');
  assert.equal(last.requestId, failed.id);
  assert.equal((last.steps[0].output as { failed: number }).failed, 1);
  await tasks.changePublication({ name, release, action: 'disable_trigger' });
  assert.equal(tasks.publications()[0].automatic, false);
  assert.ok(tools.entries().some((item) => item.name === name));
  await sources.run(source.id);
  await tasks.tick(true);
  assert.equal((await store.runs(taskId)).length, 2);
  await tasks.changePublication({
    name,
    release: tasks.publications()[0].release,
    action: 'pause',
  });
  await sources.run(source.id);
  await tasks.tick();
  assert.equal((await store.runs(taskId)).length, 2);
  assert.ok(!tools.entries().some((item) => item.name === name));
});

test('a broken optional Skill cannot take down Chat or MCP when its application is absent', async (t) => {
  const { cp, mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { chatContext, operatorContext, defaultSkillsRoot } =
    await import('../src/ai/context.ts');
  const { createOmniMcpServer } = await import('../src/ai/mcp/server.ts');
  const root = await mkdtemp(join(tmpdir(), 'ow-empty-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(defaultSkillsRoot, root, { recursive: true });
  await writeFile(
    join(root, 'omniweaver-repair-source', 'SKILL.md'),
    'invalid fixture',
  );
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db, 'empty');
  const services = {
    applications,
    settings: settingsStore,
    skillsRoot: root,
    docsRoot: root,
  } as PlatformServices;
  const tools = createPlatformTools(services);
  const chat = () =>
    chatContext(root, undefined, undefined, [], undefined, applications);
  await chat();
  assert.ok(
    !(await operatorContext(root, undefined, [], applications)).skills.some(
      (skill) => skill.id === 'omniweaver-repair-source',
    ),
  );
  await tools.invoke('skills_list', {});
  const server = createOmniMcpServer(services, tools);
  await server.close();
  await applications.change({
    id: 'collection',
    action: 'install',
    revision: 1,
  });
  await applications.change({ id: 'repair', action: 'install', revision: 2 });
  await assert.rejects(chat(), { code: 'SKILL_INVALID' });
  await applications.change({ id: 'repair', action: 'disable', revision: 3 });
  await chat();
});

test('a release can add guidance without replacing a restored default or adopting an unreviewed new module', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { readBundled, installedPrompt, installedPolicy } =
    await import('../src/applications/packages.ts');
  const { createApplicationUpdates } =
    await import('../src/applications/updates.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { createGuidanceService } = await import('../src/ai/guidance.ts');
  const apps = await openApplications(db);
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  const guidance = createGuidanceService(settingsStore);
  await guidance.change({
    action: 'save',
    expectedRevision: null,
    definition: {
      id: 'topic',
      description: 'Restore official guidance',
      mode: 'replace',
      content: await installedPrompt(db, 'topic'),
    },
  });
  const next = await readBundled('topics');
  next.manifest.version = next.manifest.version.replace(/\d+$/, patch => String(Number(patch) + 1));
  next.modules['topic.md'] = 'New topic guidance';
  const updates = createApplicationUpdates(
    db,
    apps,
    settingsStore,
    policies,
    async () => structuredClone(next),
  );
  const review = await updates.inspect('topics');
  assert.equal(review.prompts[0].customized, false);
  await updates.upgrade({
    id: review.id,
    revision: review.revision,
    review: review.review,
  });
  assert.equal(await installedPrompt(db, 'topic'), 'New topic guidance');
  await assert.rejects(guidance.get('topic'), { code: 'GUIDANCE_NOT_FOUND' });

  // An earlier official distribution did not yet package the diagnosis method.
  const key = 'method-repair-diagnosis.md';
  await db.query(
    `UPDATE application_packages SET manifest=jsonb_set(jsonb_set(manifest,'{version}','"0.9.0"'),'{methods}','["method-repair-source"]'), modules=modules-$1::text WHERE id='repair'`,
    [key],
  );
  const restarted = await openApplications(db);
  const bundle = await readBundled('repair');
  const updater = createApplicationUpdates(
    db,
    restarted,
    settingsStore,
    policies,
    async () => structuredClone(bundle),
  );
  const plan = await updater.inspect('repair');
  assert.equal(
    plan.added.find((item) => item.key === key)?.incoming,
    bundle.modules[key],
  );
  const request = {
    id: 'repair',
    revision: plan.revision,
    review: plan.review,
  };
  bundle.modules[key] += '\nModified after review';
  await assert.rejects(updater.upgrade(request), {
    code: 'APPLICATION_CONFLICT',
  });
  const checked = await updater.inspect('repair');
  await updater.upgrade({ ...request, review: checked.review });
  assert.equal(
    (await restarted.methodBodies())['method-repair-diagnosis'],
    bundle.modules[key],
  );
});

test('report and translation guidance follow installed modules independently from the parent Skill', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { defaultSkillsRoot } = await import('../src/ai/context.ts');
  const { methodFiles } = await import('../src/ai/guidance.ts');
  const applications = await openApplications(db);
  const services = {
    applications,
    settings: settingsStore,
    skillsRoot: defaultSkillsRoot,
  } as PlatformServices;
  const tools = createPlatformTools(services);
  for (const [app, key] of [
    ['report', 'method-report-ingestion'],
    ['translation', 'method-article-translation'],
  ] as const) {
    const [id, path] = methodFiles[key];
    const current = (await tools.invoke('settings_method_read', {
      id: key,
    })) as { original: string };
    assert.ok(current.original.length > 100);
    const content = 'Use the approved sample for ' + app;
    await tools.invoke('settings_guidance_change', {
      operation: {
        action: 'save',
        expectedRevision: null,
        definition: {
          id: key,
          description: 'Local procedure',
          mode: 'replace',
          content,
        },
      },
    });
    const uri = 'omniweaver://skills/' + id + '/' + path;
    assert.equal(
      (await readTextResource(services, uri, tools)).content,
      content,
    );
    await applications.change({
      id: app,
      action: 'disable',
      revision: applications.list().revision,
    });
    await tools.invoke('skills_read', { id });
    await assert.rejects(tools.invoke('skills_read', { id, path }), {
      code: 'SKILL_UNAVAILABLE',
    });
    await assert.rejects(readTextResource(services, uri, tools), {
      code: 'SKILL_UNAVAILABLE',
    });
    await applications.change({
      id: app,
      action: 'enable',
      revision: applications.list().revision,
    });
    assert.equal(
      (await readTextResource(services, uri, tools)).content,
      content,
    );
  }
});

test('a rapid re-enable cannot start a second application worker before the previous one has stopped', async () => {
  const { applicationLifecycle } =
    await import('../src/applications/lifecycle.ts');
  const lifecycle = applicationLifecycle();
  const stopping = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  lifecycle.background.set('collection', () => {
    events.push('start');
    return async () => {
      stopping.resolve();
      await release.promise;
      events.push('stop');
    };
  });
  await lifecycle.apply('collection', true);
  const stop = lifecycle.apply('collection', false);
  await stopping.promise;
  const start = lifecycle.apply('collection', true);
  await new Promise((resolve) => setImmediate(resolve));
  const pending = [...events];
  release.resolve();
  await Promise.all([start, stop]);
  await lifecycle.close();
  assert.deepEqual(pending, ['start']);
  assert.deepEqual(events, ['start', 'stop', 'start', 'stop']);
});

test('application contract is independent of release version and unknown contracts fail closed on restart', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const { readBundled, parseManifest, applicationContract } =
    await import('../src/applications/packages.ts');
  const { manifest } = await readBundled('report');
  assert.equal(manifest.contract, applicationContract);
  const { contract: _, ...legacy } = manifest;
  assert.deepEqual(parseManifest('report', legacy), manifest);
  assert.throws(
    () =>
      parseManifest('report', {
        ...manifest,
        contract: 'omniweaver.application/2',
      }),
    { code: 'APPLICATION_INCOMPATIBLE' },
  );
  await openApplications(db);
  await db.exec(
    `UPDATE application_packages SET manifest=jsonb_set(manifest,'{contract}','"omniweaver.application/2"') WHERE id='report'`,
  );
  const reopened = await openApplications(db);
  assert.ok(reopened.enabled('collection'));
  assert.ok(!reopened.enabled('report'));
  assert.equal(
    reopened.list().items.find((item) => item.id === 'report')?.state,
    'unavailable',
  );
});

test('automation declarations control only their own trigger across pause, release changes and restart', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const { applicationLifecycle } =
    await import('../src/applications/lifecycle.ts');
  const { readBundled, parseManifest } =
    await import('../src/applications/packages.ts');
  const lifecycle = applicationLifecycle();
  const events: string[] = [];
  lifecycle.register('runDiscovery', (spec) => {
    events.push('start ' + spec.intervalSeconds);
    return () => {
      events.push('stop');
    };
  });
  const apps = await openApplications(db, 'empty', lifecycle);
  const tools = createPlatformTools({ applications: apps } as PlatformServices);
  await apps.change({ id: 'collection', action: 'install', revision: 1 });
  await apps.change({ id: 'research', action: 'install', revision: 2 });
  assert.deepEqual(events, ['start 30']);
  const bundle = await readBundled('research');
  assert.throws(
    () =>
      parseManifest('research', {
        ...bundle.manifest,
        automation: { operation: 'pollSources', intervalSeconds: 5 },
      }),
    { code: 'APPLICATION_MANIFEST_INVALID' },
  );
  assert.throws(() =>
    parseManifest('research', {
      ...bundle.manifest,
      automation: { operation: 'runDiscovery', intervalSeconds: 0 },
    }),
  );
  await tools.invoke('platform_applications_change', {
    id: 'research',
    action: 'pause_automation',
    revision: 3,
  });
  assert.ok(apps.enabled('research'));
  assert.ok(tools.entries().some((item) => item.name === 'research_tasks_run'));
  assert.equal(apps.automationFor('research'), undefined);
  assert.equal(apps.automationFor('collection')?.operation, 'pollSources');
  assert.deepEqual(events, ['start 30', 'stop']);
  await assert.rejects(
    apps.change({ id: 'research', action: 'resume_automation', revision: 3 }),
    { code: 'APPLICATION_CONFLICT' },
  );
  bundle.manifest.version = '2.0.0';
  bundle.manifest.automation = {
    operation: 'runDiscovery',
    intervalSeconds: 60,
  };
  await apps.publish(bundle, 4, async () => {});
  assert.equal(
    (await openApplications(db)).automationFor('research'),
    undefined,
  );
  await apps.change({
    id: 'research',
    action: 'resume_automation',
    revision: 5,
  });
  assert.deepEqual(events, ['start 30', 'stop', 'start 60']);
  await apps.change({ id: 'research', action: 'disable', revision: 6 });
  await lifecycle.close();
  assert.deepEqual(events, ['start 30', 'stop', 'start 60', 'stop']);
});

test('the policy contract survives replacement of the entire official implementation', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const policies = createPolicies(
    settingsStore,
    fixtureExecute,
    async () => 'export default () => false;',
  );
  const { sample } = await policies.get('repair');
  const trial = {
    id: 'repair',
    sample,
    code: "import type {Input} from '@omniweaver/policy';export default (facts:Input)=>facts.failingMinutes>=20",
  };
  assert.equal((await policies.preview(trial)).decision, true);
  await assert.rejects(
    policies.preview({
      ...trial,
      code: "import type {Input} from '@omniweaver/policy';export default (facts:Input)=>facts.privateSourceCode.length>0",
    }),
  );
});

test('a running application keeps one consistent procedure, policy and late review prompt across a release', async (t) => {
  const { captureProgram } = await import('../src/applications/program.ts');
  const { installedPrompt, installedPolicy, readBundled } =
    await import('../src/applications/packages.ts');
  const { createApplicationUpdates } =
    await import('../src/applications/updates.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { readPrompt } = await import('../src/ai/context.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  const original = await readBundled('repair');
  const release = structuredClone(original);
  release.manifest.version = '2.0.0';
  release.modules['repair.md'] = 'New investigation';
  release.modules['method-repair-diagnosis.md'] = 'New procedure';
  release.modules.repair = original.modules.repair.replace('>= 240', '>= 600');
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  const updates = createApplicationUpdates(
    db,
    apps,
    settingsStore,
    policies,
    async () => structuredClone(release),
  );
  const plan = await updates.inspect('repair');
  const first = Promise.withResolvers<void>(),
    unblock = Promise.withResolvers<void>();
  const capture = () =>
    captureProgram(
      {
        settingsStore,
        promptsRoot: async (scene) => {
          const text = await installedPrompt(db, scene);
          first.resolve();
          await unblock.promise;
          return text;
        },
        methodBodies: apps.methodBodies,
      },
      ['repair', 'research-collector-review'],
      () => policies.snapshot('repair'),
    );
  const pending = capture();
  await first.promise;
  const upgrade = updates.upgrade({
    id: 'repair',
    revision: plan.revision,
    review: plan.review,
  });
  unblock.resolve();
  const before = await pending;
  await upgrade;
  const after = await capture();
  const sample = {
    sourceId: randomUUID(),
    sourceType: 'custom',
    consecutiveFailures: 3,
    failingMinutes: 300,
    failureCode: 'SOURCE_SCHEMA_CHANGED',
  };
  assert.equal(await before.policies(sample), true);
  assert.equal(await after.policies(sample), false);
  assert.equal(
    before.guidance.defaults?.['method-repair-diagnosis'],
    original.modules['method-repair-diagnosis.md'],
  );
  assert.equal(
    after.guidance.defaults?.['method-repair-diagnosis'],
    'New procedure',
  );
  assert.equal(
    await readPrompt('repair', before.promptsRoot, before.guidance),
    original.modules['repair.md'],
  );
  assert.equal(
    await readPrompt('repair', after.promptsRoot, after.guidance),
    'New investigation',
  );
  await assert.rejects(
    readPrompt('research', before.promptsRoot, before.guidance),
    { code: 'AGENT_PROMPT_MISSING' },
  );
});

test('published releases are discovered live, reviewed by content and never replace the installation on startup', async (t) => {
  const { mkdtemp, writeFile, rm, symlink, unlink } =
    await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readCandidate, releaseLimit } =
    await import('../src/applications/releases.ts');
  const { readBundled, installedPolicy } =
    await import('../src/applications/packages.ts');
  const { createApplicationUpdates } =
    await import('../src/applications/updates.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const directory = await mkdtemp(join(tmpdir(), 'ow-releases-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db);
  const policies = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  const updates = createApplicationUpdates(
    db,
    applications,
    settingsStore,
    policies,
    (id) => readCandidate(id, directory),
  );
  const tools = createPlatformTools({
    applications,
    updates,
    policies,
  } as PlatformServices);
  const list = async () =>
    (await tools.invoke('platform_applications_list', {})) as Awaited<
      ReturnType<typeof updates.check>
    >;
  const original = await readBundled('topics');
  const file = join(directory, 'topics.json');
  assert.deepEqual(await list(), applications.list());
  await writeFile(
    file,
    JSON.stringify({ ...original, modules: { ...original.modules, 'topic.md': 'changed' } }),
  );
  assert.equal(
    (
      (await list()).items.find((x) => x.id === 'topics') as {
        updateError?: string;
      }
    )?.updateError,
    'APPLICATION_VERSION_REUSED',
  );
  const candidate = {
    ...original,
    manifest: { ...original.manifest, version: '9.0.1' },
  };
  await writeFile(file, JSON.stringify(candidate));
  await writeFile(join(directory, 'report.json'), '{');
  const items = (await list()).items;
  assert.equal(
    (items.find((x) => x.id === 'report') as { updateError?: string })
      ?.updateError,
    'APPLICATION_INCOMPATIBLE',
  );
  assert.equal(items.find((x) => x.id === 'topics')?.updateAvailable, true);
  assert.equal(
    (await openApplications(db)).list().items.find((x) => x.id === 'topics')
      ?.installedVersion,
    original.manifest.version,
  );
  const stale = await updates.inspect('topics');
  candidate.modules['topic.md'] += '\nNew topic method.';
  await writeFile(file, JSON.stringify(candidate));
  await assert.rejects(
    updates.upgrade({
      id: 'topics',
      revision: stale.revision,
      review: stale.review,
    }),
    { code: 'APPLICATION_CONFLICT' },
  );
  const review = await updates.inspect('topics');
  await updates.upgrade({
    id: 'topics',
    revision: review.revision,
    review: review.review,
  });
  await unlink(file);
  const installed = (await openApplications(db))
    .list()
    .items.find((x) => x.id === 'topics')!;
  assert.equal(installed.installedVersion, '9.0.1');
  assert.equal(installed.updateAvailable, false);
  assert.equal(
    (
      await db.query(
        "SELECT installed_commit FROM application_packages WHERE id='topics'",
      )
    ).rows[0].installed_commit,
    null,
  );
  for (const raw of [
    JSON.stringify({ ...candidate, modules: {} }),
    JSON.stringify({ ...candidate, modules: { 'topic.md': 'incomplete' } }),
    JSON.stringify({
      ...candidate,
      modules: { ...candidate.modules, extra: 'x' },
    }),
    JSON.stringify(await readBundled('report')),
    ' '.repeat(releaseLimit + 1),
  ]) {
    await writeFile(file, raw);
    await assert.rejects(readCandidate('topics', directory), {
      code: 'APPLICATION_INCOMPATIBLE',
    });
  }
  await unlink(file);
  await writeFile(join(directory, 'other.json'), JSON.stringify(candidate));
  await symlink('other.json', file);
  await assert.rejects(readCandidate('topics', directory), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
});

test('a release can remove the repair button independently from its history and manual tools', async t => {
  const {db} = await setup();
  t.after(()=>db.close());
  const {readBundled,parseManifest} = await import('../src/applications/packages.ts');
  const apps = await openApplications(db);
  const release = await readBundled('repair');
  release.manifest = parseManifest('repair',{...release.manifest,version:'9.8.7',sourceAction:null});
  await apps.publish(release,apps.list().revision,async()=>{});
  const reopened = await openApplications(db);
  const item = reopened.list().items.find(x=>x.id==='repair')!;
  assert.equal(item.sourceAction,null);
  assert.ok(item.views.includes('source.repair-history'));
  assert.ok(reopened.enabled('repair'));
});

test('missing application storage blocks admission without changing installation choices or the original', async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  const {applicationLifecycle}=await import('../src/applications/lifecycle.ts');
  const before=(await openApplications(db)).list();
  const apps=await openApplications(db,'default',applicationLifecycle(id=>id!=='collection'));
  assert.equal(apps.list().items.find(i=>i.id==='collection')?.storageMissing,true);
  assert.equal(apps.list().items.find(i=>i.id==='repair')?.state,'unavailable');
  assert.ok(!apps.enabled('research'));
  assert.ok(apps.enabled('topics'));
  const tools=createPlatformTools({applications:apps} as PlatformServices);
  assert.ok(!tools.entries().some(t=>t.name==='sources_list'||t.name==='sources_repair'));
  await assert.rejects(apps.change({id:'collection',action:'disable',revision:before.revision}),{code:'APPLICATION_STORAGE_MISSING'});
  assert.deepEqual((await openApplications(db)).list(),before);
});

test('releases may withdraw and restore owned views without losing instance labels, visibility or access',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  const {readBundled,parseManifest}=await import('../src/applications/packages.ts');
  const applications=await openApplications(db);
  const tools=createPlatformTools({applications} as PlatformServices);
  const id='repair',view='chat.repairs';
  const change={id,view,action:'rename',title:'后台诊断',revision:1} as const;
  await tools.invoke('platform_applications_change',change);
  await assert.rejects(applications.change(change),{code:'APPLICATION_CONFLICT'});
  await applications.change({id,view,action:'hide',revision:2});
  const release=await readBundled(id);
  assert.throws(()=>parseManifest(id,{...release.manifest,views:['research.list']}),{code:'APPLICATION_MANIFEST_INVALID'});
  assert.throws(()=>parseManifest(id,{...release.manifest,viewTitles:{'research.list':{title:'X',englishTitle:'Y'}}}),{code:'APPLICATION_MANIFEST_INVALID'});
  const reduced=structuredClone(release);
  reduced.manifest.version='2.0.0';
  reduced.manifest.views=reduced.manifest.views.filter(x=>x!==view);
  delete reduced.manifest.viewTitles![view];
  delete reduced.manifest.layouts![view];
  await applications.publish(reduced,3,async()=>{});
  const active=applications.list().items.find(x=>x.id===id)!;
  assert.ok(!active.views.includes(view)&&!active.hiddenViews.includes(view));
  assert.equal(active.customTitles[view],undefined);
  assert.ok(applications.enabled(id));
  await assert.rejects(applications.change({...change,revision:4}),{code:'INVALID_ARGUMENT'});
  release.manifest.version='2.1.0';
  release.manifest.viewTitles![view].title='新版诊断';
  await applications.publish(release,4,async()=>{});
  const restarted=await openApplications(db);
  const restored=restarted.list().items.find(x=>x.id===id)!;
  assert.equal(restored.customTitles[view],'后台诊断');
  assert.ok(restored.hiddenViews.includes(view));
  const reset=await restarted.change({...change,revision:5,title:null});
  const item=reset.items.find(x=>x.id===id)!;
  assert.equal(item.customTitles[view],undefined);
  assert.equal(item.viewTitles?.[view].title,'新版诊断');
  assert.ok(item.hiddenViews.includes(view));
});

test('record sections remain owner scoped, independently ordered and reset to the latest official defaults',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  const {readBundled,parseManifest}=await import('../src/applications/packages.ts');
  const apps=await openApplications(db);
  const tools=createPlatformTools({applications:apps} as PlatformServices);
  const id='repair',view='source.repair-history';
  const original=await readBundled(id);
  const input={id,action:'arrange',view,revision:1,sections:['diagnosis','summary']} as const;
  for(const sections of [['feedback'],['summary','summary'],['<img>'],[]]){
    await assert.rejects(tools.invoke('platform_applications_change',{...input,sections}));
    assert.throws(()=>parseManifest(id,{...original.manifest,layouts:{[view]:sections}}));
  }
  await assert.rejects(tools.invoke('platform_applications_change',{...input,id:'research'}));
  await assert.rejects(tools.invoke('platform_applications_change',{...input,view:'settings.repair'}));
  assert.equal(apps.list().revision,1);
  await tools.invoke('platform_applications_change',input);
  await assert.rejects(tools.invoke('platform_applications_change',input),{code:'APPLICATION_CONFLICT'});
  original.manifest.version='2.0.0';
  original.manifest.layouts![view]=['actions','summary'];
  await apps.publish(original,2,async()=>{});
  const reopened=await openApplications(db);
  const item=reopened.list().items.find(i=>i.id===id)!;
  assert.deepEqual(item.layouts[view].sections,input.sections);
  assert.deepEqual(item.layouts[view].defaults,['actions','summary']);
  assert.equal(item.layouts['chat.repairs'].customized,false);
  const restored=await reopened.change({...input,revision:3,sections:null});
  assert.deepEqual(restored.items.find(i=>i.id===id)!.layouts[view].sections,['actions','summary']);
});

test('application workflow grants narrow live without removing owner tools or affecting the core',async t=>{
  const {db,settingsStore}=await setup();
  t.after(()=>db.close());
  const {parseManifest,readBundled}=await import('../src/applications/packages.ts');
  const apps=await openApplications(db);
  const tools=createPlatformTools({applications:apps} as PlatformServices);
  const catalog=async()=>await tools.invoke('tasks_contract',{}) as {platformTools:string[],documentEventTools:string[]};
  const input='task_article_translation_input';
  const save='task_article_translation_save';
  const status='items_translation_status';
  const bundle=await readBundled('translation');
  const before=await catalog();
  assert.ok(before.platformTools.includes(input));
  assert.deepEqual(before.documentEventTools,[input,save]);
  for(const workflowTools of [[input],[save],['sources_get'],['settings_llm_set'],[status,status]]){
    assert.throws(()=>parseManifest('translation',{...bundle.manifest,workflowTools}),{code:'APPLICATION_MANIFEST_INVALID'});
  }
  bundle.manifest.version='2.0.0';
  bundle.manifest.workflowTools=[status];
  const {createApplicationUpdates}=await import('../src/applications/updates.ts');
  const {createPolicies}=await import('../src/policies/service.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const policies=createPolicies(settingsStore,fixtureExecute,async()=>{throw Error('No policy required');});
  const updates=createApplicationUpdates(db,apps,settingsStore,policies,async()=>bundle);
  const plan=await updates.inspect('translation');
  assert.deepEqual(plan.workflowChanges.removed,[input,save,'items_translation_statuses']);
  assert.deepEqual(plan.workflowChanges.added,[]);
  await updates.upgrade({id:'translation',review:plan.review,revision:1});
  const narrowed=await catalog();
  assert.deepEqual(narrowed.documentEventTools,[]);
  assert.ok(narrowed.platformTools.includes('table_rows_get'));
  assert.ok(narrowed.platformTools.includes(status));
  assert.ok(!narrowed.platformTools.includes(save));
  assert.ok(tools.entries().some(tool=>tool.name===input));
  const id=randomUUID();
  await assert.rejects(tools.invoke(input,{itemId:id},{taskRun:{id,taskId:id,itemIds:[id]}}),{code:'TASK_TOOL_DENIED'});
  assert.equal((await openApplications(db)).workflowToolAvailable(input),false);
  await apps.change({id:'translation',revision:2,action:'disable'});
  assert.ok(!(await catalog()).platformTools.includes(status));
  assert.ok((await catalog()).platformTools.includes('items_read_text'));
  const legacy=await readBundled('translation');
  delete legacy.manifest.workflowTools;
  legacy.manifest.version='2.1.0';
  await apps.publish(legacy,3,async()=>{});
  assert.equal(apps.workflowToolAvailable(input),false);
  await apps.change({id:'translation',revision:4,action:'enable'});
  assert.deepEqual((await catalog()).platformTools,before.platformTools);
});

test('the task contract on an empty platform contains an executable example without collection or translation grants',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  const applications=await openApplications(db,'empty');
  const tools=createPlatformTools({applications} as PlatformServices);
  const contract=await tools.invoke('tasks_contract',{}) as {example:{nodes:{tools:string[];code:string}[]};platformTools:string[];documentEventTools:string[]};
  assert.deepEqual(contract.documentEventTools,[]);
  assert.deepEqual(contract.example.nodes[0].tools,[]);
  assert.ok(!contract.platformTools.some(name=>name.startsWith('items_')||name.startsWith('sources_')||name.includes('translation')));
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const {compile}=await import('@omniweaver/runtime');
  const {taskDeclarations}=await import('../src/tasks/contracts.ts');
  const prepared=await compile(contract.example.nodes[0].code,{moduleName:'@omniweaver/task',declarations:taskDeclarations,entryCheck:'export {}'});
  assert.deepEqual(await fixtureExecute({prepared,input:{units:4,price:3},contextFactory:'(input)=>({input})',capabilities:{}}),{total:12});
});

test('a legacy report application adds a reviewed policy only after all new decision samples pass',async t=>{
  const {db,settingsStore}=await setup();
  t.after(()=>db.close());
  const {readBundled,installedPolicy}=await import('../src/applications/packages.ts');
  const {createPolicies}=await import('../src/policies/service.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const {createApplicationUpdates}=await import('../src/applications/updates.ts');
  const release=await readBundled('report');
  const key='report-retry';
  const original=release.modules[key];
  await openApplications(db);
  await db.query("UPDATE application_packages SET manifest=$1::jsonb,modules=modules-'report-retry' WHERE id='report'",[JSON.stringify({...release.manifest,version:'1.2.0',policies:[]})]);
  const applications=await openApplications(db);
  const policies=createPolicies(settingsStore,fixtureExecute,id=>installedPolicy(db,id));
  const updates=createApplicationUpdates(db,applications,settingsStore,policies,async()=>release);
  const tools=createPlatformTools({applications,policies,updates} as PlatformServices);
  await assert.rejects(tools.invoke('settings_policy_get',{id:key}),{code:'APPLICATION_DISABLED'});
  release.modules[key]="export default function decide(input:{attempt:number}){return input.attempt===7 ? 1 : 20;}";
  const invalid=await updates.inspect('report');
  assert.equal(invalid.addedPolicies[0].key,key);
  const approval={id:'report',review:invalid.review,revision:invalid.revision};
  await assert.rejects(updates.upgrade(approval),{code:'POLICY_INVALID'});
  assert.equal(applications.list().revision,invalid.revision);
  release.modules[key]=original;
  await assert.rejects(updates.upgrade(approval),{code:'APPLICATION_CONFLICT'});
  const plan=await updates.inspect('report');
  await updates.upgrade({...approval,review:plan.review});
  const result=await tools.invoke('settings_policy_get',{id:key}) as {code:string};
  assert.equal(result.code,original);
  assert.equal(await installedPolicy(db,key),original);
  await applications.change({id:'report',action:'disable',revision:plan.revision+1});
  await assert.rejects(tools.invoke('settings_policy_get',{id:key}),{code:'APPLICATION_DISABLED'});
});

test('collection cards preserve legacy defaults and accept only safe display fields through the shared tool', async t => {
  const {db} = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  const id = 'collection', view = 'source.list';
  const layout = (catalog: typeof apps) => catalog.list().items.find(item => item.id === id)!.layouts[view];
  assert.deepEqual(layout(apps).defaults, ['sourceType','origin']);
  const tools = createPlatformTools({applications:apps} as PlatformServices);
  const change = {id, view, action:'arrange', revision:1, sections:['itemCount','interval','origin']};
  for (const key of ['credentials','url','diagnosis','config','__proto__'])
    await assert.rejects(tools.invoke('platform_applications_change',{...change, sections:[key]}));
  await tools.invoke('platform_applications_change', change);
  assert.deepEqual(layout(await openApplications(db)).sections,change.sections);
  await tools.invoke('platform_applications_change',{...change, revision:2, sections:null});
  await db.query("UPDATE application_packages SET manifest=manifest-'layouts' WHERE id='collection'");
  assert.deepEqual(layout(await openApplications(db)).sections,['sourceType','origin']);
});

test('application chat guidance follows the installed package, owner edits and live activation in Chat and MCP', async t => {
  const {db,settingsStore}=await setup();
  t.after(()=>db.close());
  const {installedPrompt} = await import('../src/applications/packages.ts');
  const {chatContext,defaultSkillsRoot}=await import('../src/ai/context.ts');
  const {loadGuidance}=await import('../src/ai/guidance.ts');
  const apps=await openApplications(db);
  const id='chat-research';
  const promptsRoot=(scene:import('../src/ai/guidance.ts').Scene)=>installedPrompt(db,scene);
  const tools=createPlatformTools({applications:apps,settings:settingsStore,docsRoot:'/unavailable',skillsRoot:defaultSkillsRoot,promptsRoot} as PlatformServices);
  const read = async () => {
    const guidance = await loadGuidance(settingsStore,apps.methodBodies);
    const chat = (compact:boolean)=>chatContext(defaultSkillsRoot,promptsRoot,undefined,guidance,()=>compact,apps);
    const external = await tools.invoke('context_bootstrap',{}) as {base:string};
    return [(await chat(false)).content,(await chat(true)).content,external.base];
  };
  await db.query("UPDATE application_packages SET modules=jsonb_set(modules,'{chat-research.md}',to_jsonb($1::text)) WHERE id='research'",['Installed discovery instructions']);
  for (const text of await read()) assert.match(text,/Installed discovery instructions/);
  await tools.invoke('settings_guidance_change',{operation:{action:'save',expectedRevision:null,definition:{
    id,description:'Local discovery',mode:'replace',content:'Local discovery instructions',
  }}});
  for(const text of await read()){
    assert.match(text,/Local discovery instructions/);
    assert.doesNotMatch(text,/Installed discovery instructions/);
  }
  await apps.change({id:'research',action:'disable',revision:1});
  for(const text of await read()) assert.doesNotMatch(text,/Local discovery instructions|Installed discovery instructions|When the user asks to set up topic discovery/);
  await assert.rejects(tools.invoke('settings_prompt_read',{id}),{code:'APPLICATION_DISABLED'});
  await apps.change({id:'research',action:'enable',revision:2});
  for(const text of await read()) assert.match(text,/Local discovery instructions/);
  await db.query("UPDATE application_packages SET modules=modules-'chat-research.md' WHERE id='research'");
  await assert.rejects(read(),{code:'AGENT_PROMPT_MISSING'});
});

test('a legacy application never advertises an uninstalled chat scene or needs one to start',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  await openApplications(db);
  await db.query("UPDATE application_packages SET modules=modules-'chat-collection.md',manifest=jsonb_set(manifest,'{prompts}',(manifest->'prompts')-'chat-collection') WHERE id='collection'");
  const apps=await openApplications(db);
  assert.equal(apps.enabled('collection'),true);
  const {guidanceAvailable}=await import('../src/applications/catalog.ts');
  assert.equal(guidanceAvailable(apps,'chat-collection'),false);
  const {chatContext}=await import('../src/ai/context.ts');
  const {installedPrompt}=await import('../src/applications/packages.ts');
  await chatContext(undefined,scene=>installedPrompt(db,scene),undefined,[],undefined,apps);
});

test('external accounts are optional and independent of platform access and anonymous collection',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  const apps=await openApplications(db);
  const services={applications:apps} as PlatformServices;
  const tools=createPlatformTools(services);
  const has=(name:string)=>tools.entries().some(item=>item.name===name);
  const contract=async()=>await tools.invoke('platform_contract',{}) as Record<string,unknown>;
  assert.ok(has('auth_sites_list'));
  assert.ok((await contract()).authDeclarations);
  await apps.change({id:'accounts',action:'disable',revision:1});
  assert.ok(has('sources_list') && has('http_request') && has('settings_get'));
  assert.ok(!has('auth_sites_list'));
  assert.ok(!(await contract()).authDeclarations);
  assert.equal(routeAvailable(apps,'/api/auth/callback/oauth2/account/profile'),false);
  assert.equal(routeAvailable(apps,'/api/settings'),true);
  assert.equal(routeAvailable(apps,'/api/sources'),true);
  await assert.rejects(tools.invoke('auth_connections_list',{}),{code:'TOOL_NOT_FOUND'});
  await assert.rejects(readTextResource(services,'omniweaver://contracts/auth',tools),{code:'TOOL_NOT_FOUND'});
  await assert.rejects(readTextResource(services,'omniweaver://auth-drivers/test/code',tools),{code:'TOOL_NOT_FOUND'});
  await assert.rejects(tools.invoke('http_request',{url:'https://example.invalid',auth:{connectionId:randomUUID(),grant:'read',secretName:'session'}}),{code:'APPLICATION_DISABLED'});
  await apps.change({id:'accounts',action:'uninstall',revision:2});
  const reopened=await openApplications(db);
  assert.equal(reopened.enabled('accounts'),false);
  assert.equal(reopened.enabled('collection'),true);
  await reopened.change({id:'accounts',action:'install',revision:3});
  assert.equal(reopened.enabled('accounts'),true);
});

for (const preset of ['default','empty']) test('introducing external accounts preserves the previous '+preset+' catalog on restart',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  await openApplications(db,preset);
  await db.query("DELETE FROM application_packages WHERE id='accounts'");
  await db.query("UPDATE application_installation SET applications=applications-'accounts'");
  const current=await openApplications(db);
  assert.equal(current.enabled('accounts'),preset==='default');
  assert.equal(current.enabled('collection'),preset==='default');
  assert.deepEqual((await openApplications(db)).list(),current.list());
});

test('native application contracts have unambiguous ownership without claiming dynamic or platform operations',async()=>{
  const {native,applicationId,routeOwner,toolOwner,storageReadiness}=await import('../src/applications/native.ts');
  const registry=createPlatformTools({} as PlatformServices);
  for(const {name} of registry.entries()){
    const owner=toolOwner(name);
    if(owner)assert.ok(applicationId.options.includes(owner),name);
  }
  for(const [id,path,tool] of [
    ['models','/api/settings/llm','settings_llm_set'],
    ['chat','/api/agent/chat','conversations_list'],
    ['workflows','/api/tasks/validate','tasks_save'],
    ['repair','/api/sources/s1/repair','sources_repair'],
    ['repair','/api/sources/s1/repairs','repairs_list'],
    ['translation','/api/settings/translation','items_translation_status'],
    ['collection','/api/sources/s1/items','items_list'],
    ['accounts','/api/auth/sites','auth_sites_list'],
    ['topics','/api/topics/directory','topics_directory'],
    ['research','/api/research/tasks','research_tasks_list'],
    ['report','/api/report-endpoints','report_endpoints_list'],
  ] as const){
    assert.equal(routeOwner(path),id);
    assert.equal(toolOwner(tool),id);
    assert.equal(applicationId.options.filter(key=>native[key].routes.test(path)).length,1);
  }
  assert.equal(toolOwner('topics__sales'),'topics');
  assert.equal(toolOwner('topics_fake'),undefined);
  for(const path of ['/api/services/biz_new','/api/settings','/api/tables','/mcp']) assert.equal(routeOwner(path),undefined);
  for(const name of ['biz_new','mcp_clients_list','settings_get']) assert.equal(toolOwner(name),undefined);
  const schema=Object.fromEntries(Object.values(native).flatMap(app=>app.storage.map(key=>[key,true])));
  for(const id of applicationId.options) {
    if (!native[id].storage.length) continue;
    const ready=storageReadiness({...schema,[native[id].storage[0]]:false});
    assert.deepEqual(applicationId.options.filter(key=>!ready(key)),[id]);
  }
  assert.throws(()=>storageReadiness({...schema,settings:false}),/DATABASE_SCHEMA_MISSING/);
});

test(
  'pending guidance reads cannot fall back to bundled text after application deactivation',
  { timeout: 15000 },
  async (t) => {
    const { db, settingsStore } = await setup();
    t.after(() => db.close());
    const { defaultSkillsRoot } = await import('../src/ai/context.ts');
    const { installedPrompt } = await import('../src/applications/packages.ts');
    const applications = await openApplications(db);
    let promptReads = 0;
    const services = {
      applications,
      settings: settingsStore,
      skillsRoot: defaultSkillsRoot,
      promptsRoot: (name) => {
        promptReads++;
        return installedPrompt(db, name);
      },
    } as PlatformServices;
    const tools = createPlatformTools(services);
    const read = settingsStore.get.bind(settingsStore);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let readers = 0;
    settingsStore.get = async (key) => {
      if (key === 'instance_guidance') {
        if (++readers === 4) started.resolve();
        await resume.promise;
      }
      return read(key);
    };
    const skill = 'omniweaver-repair-source';
    const pending = Promise.allSettled([
      tools.invoke('skills_read', { id: skill }),
      tools.invoke('settings_method_read', { id: 'method-repair-source' }),
      tools.invoke('settings_prompt_read', { id: 'repair' }),
      readTextResource(
        services,
        'omniweaver://skills/' + skill + '/SKILL.md',
        tools,
      ),
    ]);
    await started.promise;
    try {
      await applications.change({
        id: 'repair',
        action: 'disable',
        revision: 1,
      });
    } finally {
      resume.resolve();
    }
    assert.deepEqual(
      (await pending).map((result) =>
        result.status === 'rejected'
          ? result.reason.code
          : 'unexpected-success',
      ),
      Array(4).fill('APPLICATION_CONFLICT'),
    );
    assert.equal(promptReads, 0);
    settingsStore.get = read;
    await applications.change({ id: 'repair', action: 'enable', revision: 2 });
    const restored = (await tools.invoke('settings_prompt_read', {
      id: 'repair',
    })) as {
      original: string;
      effective: string;
    };
    assert.equal(restored.original, await installedPrompt(db, 'repair'));
    assert.equal(restored.effective, restored.original);
    assert.equal(promptReads, 1);
  },
);

test('former built-ins migrate once and chat withdrawal keeps models and runtime available',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  await openApplications(db);
  await db.query("DELETE FROM application_packages WHERE id IN ('models','workflows','chat')");
  await db.query("UPDATE application_installation SET applications=applications-'models'-'workflows'-'chat'");
  const apps=await openApplications(db);
  assert.ok(apps.enabled('chat') && apps.enabled('workflows'));
  await assert.rejects(apps.change({id:'models',action:'disable',revision:apps.list().revision}),{code:'APPLICATION_DEPENDENCY'});
  for (const id of ['chat','workflows'] as const)
    await apps.change({id,action:'disable',revision:apps.list().revision});
  const restored=await openApplications(db);
  assert.ok(!routeAvailable(restored,'/api/agent/chat/stream'));
  assert.ok(!routeAvailable(restored,'/api/tasks/validate'));
  assert.ok(routeAvailable(restored,'/api/settings/llm'));
  assert.ok(routeAvailable(restored,'/api/tasks/123/run'));
  assert.equal(restored.modelDefault(['chat']),'general');
  assert.ok(restored.enabled('translation'));
});

test('hot releases change model routing, conversation instructions and workflow starters independently',async t=>{
  const {db,settingsStore}=await setup();
  t.after(()=>db.close());
  const apps=await openApplications(db);
  const {readBundled,installedPrompt}=await import('../src/applications/packages.ts');
  const {createApplicationUpdates}=await import('../src/applications/updates.ts');
  const {createPolicies}=await import('../src/policies/service.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const policies=createPolicies(settingsStore,fixtureExecute,async()=>{throw Error('No policy required')});
  const {createLlmSettings}=await import('../src/ai/llm/settings.ts');
  const llm=createLlmSettings(settingsStore,{chat:async()=>{throw Error('No provider calls')}},undefined,undefined,undefined,fixtureExecute,()=>apps.enabled('models'),apps.modelDefault);
  await llm.update({enabled:true,model:'local',endpoint:'https://model.example/v1'});
  for (const id of ['models','chat','workflows'] as const) {
    const release=await readBundled(id);
    release.manifest.version='1.1.0';
    if (id==='models') release.manifest.modelDefaults!.chat='advanced';
    if (id==='chat') release.modules['chat.md']='Updated chat instructions';
    if (id==='workflows') release.manifest.starters![0].title='新模板';
    const updates=createApplicationUpdates(db,apps,settingsStore,policies,async()=>release);
    const plan=await updates.inspect(id);
    await updates.upgrade({id,review:plan.review,revision:plan.revision});
    await assert.rejects(updates.upgrade({id,review:plan.review,revision:plan.revision}),{code:'APPLICATION_CONFLICT'});
  }
  for (const current of [apps,await openApplications(db)]) {
    assert.equal(current.modelDefault(['chat']),'advanced');
    assert.equal(await installedPrompt(db,'chat'),'Updated chat instructions');
    assert.equal(current.list().items.find(i=>i.id==='workflows')?.starters?.[0].title,'新模板');
    const registry=createPlatformTools({applications:current} as PlatformServices);
    const contract=await registry.invoke('tasks_contract',{}) as {example:{name:string}};
    assert.equal(contract.example.name,'新模板');
  }
  await apps.change({id:'chat',action:'disable',revision:apps.list().revision});
  assert.equal((await llm.getPrivate()).model,'local');
  await apps.change({id:'models',action:'disable',revision:apps.list().revision});
  await assert.rejects(llm.getPrivate(),{code:'APPLICATION_DISABLED'});
});
