import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createResearchStore } from '../src/persistence/research-store.ts';
import { researchTaskInput } from '../src/research/contracts.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTopicService, topicDefinition } from '../src/topics/service.ts';
import { topicRss } from '../src/topics/rss.ts';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import { setup } from './helpers.ts';

const workflow = (options: Record<string, unknown> = {}) =>
  taskDefinitionSchema.parse({
    name: 'Processing workflow',
    nodes: [
      {
        id: 'process',
        name: 'Process',
        code: 'export default async function () { return null; }',
      },
    ],
    ...options,
  });
const contract = {
  id: 'records_v1',
  title: 'Published records',
  schema: {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
  },
};

test('topic inventories read bounded metadata while complete custom pages remain available by ID', async () => {
  const { db } = await setup();
  try {
    const topics = createTopicService(db);
    const tables = createTableService(db);
    await tables.save(contract);
    const saved = await topics.save({
      definition: {
        name: 'Large topic page',
        objective: 'Keep full content off the inventory path',
        views: [
          {
            id: 'reading',
            title: 'Reading',
            tableId: contract.id,
            fields: [{ key: 'title', label: 'Title' }],
          },
        ],
        page: {
          html: '<main>' + 'Visible article text. '.repeat(8000) + '</main>',
          css: '/* ' + 'Retained styling. '.repeat(4000) + ' */',
        },
      },
    });
    let transferred = 0;
    const catalog = createTopicService({
      ...db,
      query: async (...args) => {
        const result = await db.query(...args);
        transferred += Buffer.byteLength(JSON.stringify(result.rows));
        return result;
      },
    });
    const items = await catalog.list();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, saved.id);
    assert.equal(items[0].viewCount, 1);
    assert.equal(items[0].objective, saved.objective);
    assert.ok(
      transferred < 16 * 1024,
      `inventory read ${transferred} bytes of database content`,
    );
    assert.deepEqual((await topics.get(saved.id)).page, saved.page);
  } finally {
    await db.close();
  }
});

test('custom topic pages round-trip through shared tools, revisions and explicit default-page restoration', async () => {
  const { db } = await setup();
  try {
    const topics = createTopicService(db);
    const tools = createPlatformTools({ topics } as PlatformServices);
    const page = {
      html: '<main><h1>Research journal</h1></main>',
      css: 'main { max-width: 70rem; margin: auto; }',
    };
    const { topic: created } = (await tools.invoke('topics_save', {
      definition: { name: 'Research journal', page },
    })) as { topic: Awaited<ReturnType<typeof topics.get>> };
    assert.deepEqual((await topics.get(created.id)).page, page);
    assert.equal(Object.hasOwn((await topics.list())[0], 'page'), false);
    const definition = {
      name: created.name,
      views: created.views,
      taskIds: created.taskIds,
      page: { ...page, html: '<main>Revised journal</main>' },
    };
    const changed = await topics.save({
      id: created.id,
      revision: created.revision,
      definition,
    });
    assert.equal(changed.revision, created.revision + 1);
    await assert.rejects(
      topics.save({ id: created.id, revision: created.revision, definition }),
      { code: 'TOPIC_REVISION_CONFLICT' },
    );
    assert.equal(
      (await topics.get(created.id)).page?.html,
      definition.page.html,
    );
    const restored = await topics.save({
      id: changed.id,
      revision: changed.revision,
      definition: { ...definition, page: null },
    });
    assert.equal(restored.page, null);
    for (const invalid of [
      { html: 1 },
      { html: '', css: '', script: 'alert(1)' },
      { html: 'x'.repeat(200001) },
      { html: '', css: 'x'.repeat(100001) },
    ])
      assert.equal(
        topicDefinition.safeParse({ name: 'Journal', page: invalid }).success,
        false,
      );
  } finally {
    await db.close();
  }
});

test('reader presets compose with categories without replacing the fixed view scope', () => {
  const view = {
    id: 'observations',
    title: 'Observations',
    tableId: 'field_notes',
    where: { published: true },
    fields: [{ key: 'heading', label: 'Heading' }],
  };
  const preset = {
    id: 'verified',
    label: 'Verified',
    where: { verified: true, site: 'north' },
  };
  const parse = (presets: unknown) =>
    topicDefinition.safeParse({
      name: 'Field notes',
      views: [
        {
          ...view,
          reader: {
            filter: {
              field: 'category',
              label: 'Category',
              values: ['Birds', 'Plants'],
            },
            presets,
          },
        },
      ],
    });
  assert.equal(parse([preset]).success, true);
  for (const presets of [
    [],
    [preset, preset],
    [{ ...preset, where: {} }],
    [{ ...preset, where: { published: true } }],
    [{ ...preset, where: { category: 'Birds' } }],
    [{ ...preset, where: { verified: { operator: 'any' } } }],
    [{ ...preset, where: { site: 'x'.repeat(201) } }],
    [{ ...preset, where: { '': true } }],
    [
      {
        ...preset,
        where: Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => ['field' + i, true]),
        ),
      },
    ],
  ])
    assert.equal(parse(presets).success, false);
});

test('reader media mappings accept arbitrary record fields without accepting extra rendering options', () => {
  const definition = {
    name: 'Field observation archive',
    views: [
      {
        id: 'entries',
        title: 'Observations',
        tableId: 'field_notes',
        fields: [{ key: 'heading', label: 'Heading' }],
        reader: { media: { images: 'figures', avatar: 'observerPortrait' } },
      },
    ],
  };
  const parsed = topicDefinition.parse(definition);
  assert.deepEqual(parsed.views[0].reader?.media, {
    images: 'figures',
    avatar: 'observerPortrait',
  });
  for (const media of [
    { images: '' },
    { avatar: 'x'.repeat(121) },
    { images: 'figures', html: 'markup' },
  ]) {
    assert.equal(
      topicDefinition.safeParse({
        ...definition,
        views: [{ ...definition.views[0], reader: { media } }],
      }).success,
      false,
    );
  }
  assert.equal(
    topicDefinition.safeParse({
      ...definition,
      views: [{ ...definition.views[0], reader: {} }],
    }).success,
    true,
  );
});

test('related records may use the same view while links cannot escape topic scope or highlight themselves', () => {
  const view = {
    id: 'records',
    title: 'Observations',
    tableId: 'field_notes',
    fields: [{ key: 'heading', label: 'Heading' }],
  };
  const definition = {
    name: 'Observations',
    views: [
      {
        ...view,
        reader: {
          related: {
            view: 'records',
            localField: 'group',
            remoteField: 'group',
          },
        },
      },
    ],
  };
  assert.equal(topicDefinition.safeParse(definition).success, true);
  for (const reader of [
    { highlight: 'records' },
    { related: { view: 'outside', localField: 'group', remoteField: 'group' } },
  ]) {
    assert.equal(
      topicDefinition.safeParse({
        name: 'Observations',
        views: [{ ...view, reader }],
      }).success,
      false,
    );
  }
});

test('catalog configuration preserves the publication scope and linked workflow grant', () => {
  const taskId = randomUUID();
  const view = {
    id: 'archive',
    title: 'Archive',
    tableId: contract.id,
    itemField: 'itemId',
    where: { section: 'first' },
    fields: [{ key: 'title', label: 'Title' }],
  };
  const catalog = {
    columns: ['title'],
    exportSheet: 'Archive',
    action: { taskId, inputField: 'itemId', label: 'Process' },
  };
  const valid = (configuration: unknown, taskIds: string[]) =>
    topicDefinition.safeParse({
      name: 'Records',
      taskIds,
      views: [{ ...view, reader: { catalog: configuration } }],
    }).success;
  assert.equal(valid(catalog, [taskId]), true);
  assert.equal(valid({ ...catalog, layout: 'media' }, [taskId]), true);
  assert.equal(
    valid({ ...catalog, layout: 'media', durationField: 'notExposed' }, [
      taskId,
    ]),
    false,
  );
  assert.equal(
    topicDefinition.safeParse({
      name: 'Media',
      views: [
        {
          ...view,
          itemField: undefined,
          reader: { catalog: { columns: ['title'], layout: 'media' } },
        },
      ],
    }).success,
    false,
  );
  assert.equal(valid(catalog, []), false);
  assert.equal(valid({ ...catalog, columns: ['private'] }, [taskId]), false);
  assert.equal(
    valid(
      {
        ...catalog,
        filters: [
          {
            label: 'Other section',
            field: 'section',
            options: [{ label: 'Second', value: 'second' }],
          },
        ],
      },
      [taskId],
    ),
    false,
  );
});

test('topic RSS exports only the selected view with escaped fields and safe links', async () => {
  const { db } = await setup();
  try {
    const tables = createTableService(db);
    const topics = createTopicService(db);
    await tables.save(contract);
    const now = new Date().toISOString();
    await tables.putRow(contract.id, 'real', {
      title: '<Story> & one',
      summary: 'A & B',
      original: 'https://fixture.example/report?a=1&b=2',
      status: 'published',
      date: now,
      private: 'opaque',
    });
    await tables.putRow(contract.id, 'fallback', {
      title: 'Fallback',
      summary: 'Public',
      original: 'javascript:alert(1)',
      status: 'published',
      date: now,
    });
    await tables.putRow(contract.id, 'calendar', {
      title: 'Calendar date',
      summary: 'Only the day is known',
      status: 'published',
      date: now.slice(0, 10),
    });
    await tables.putRow(contract.id, 'draft', {
      title: 'Hidden draft',
      status: 'draft',
      date: now,
    });
    await tables.putRow(contract.id, 'old', {
      title: 'Old story',
      status: 'published',
      date: '2000-01-01T00:00:00.000Z',
    });
    const topic = await topics.save({
      definition: {
        name: 'News & notes',
        views: [
          {
            id: 'stories',
            title: 'Stories',
            tableId: contract.id,
            where: { status: 'published' },
            fields: [
              { key: 'title', label: 'Title' },
              { key: 'summary', label: 'Summary' },
              { key: 'original', label: 'Original' },
            ],
            reader: {
              mode: 'feed',
              summary: 'summary',
              original: 'original',
              date: 'date',
              recentHours: 48,
            },
          },
        ],
      },
    });
    const content = await topicRss(
      topics,
      tables,
      topic.id,
      'stories',
      new URL('https://reader.example/'),
    );
    assert.equal((content.match(/<item>/g) ?? []).length, 3);
    assert.equal((content.match(/<pubDate>/g) ?? []).length, 2);
    assert.match(content, /Calendar date/);
    assert.match(content, /News &amp; notes/);
    assert.match(content, /&lt;Story&gt; &amp; one/);
    assert.match(content, /<description>A &amp; B<\/description>/);
    assert.match(content, /report\?a=1&amp;b=2/);
    assert.match(content, /#view=stories&amp;item=fallback/);
    assert.doesNotMatch(content, /opaque|Hidden draft|Old story|javascript:/);
    const direct = await tables.rows({ tableId: contract.id, key: 'old' });
    assert.equal(direct.items[0]?.key, 'old');
  } finally {
    await db.close();
  }
});

test('topics preserve mixed inputs and views through the shared tool contract', async () => {
  const { db } = await setup();
  try {
    const tasks = createTaskStore(db);
    const topics = createTopicService(db);
    const tables = createTableService(db);
    const tools = createPlatformTools({ topics } as PlatformServices);
    const rawTask = randomUUID();
    const derivedTask = randomUUID();
    await tables.save(contract);
    await tasks.save(
      rawTask,
      workflow({ onCollection: { contentKinds: ['message'] } }),
    );
    await tasks.save(
      derivedTask,
      workflow({ onTable: { tableId: contract.id } }),
    );
    const definition = {
      name: 'Operations',
      taskIds: [rawTask, derivedTask],
      views: [
        {
          id: 'results',
          title: 'Results',
          tableId: contract.id,
          fields: [{ key: 'title', label: 'Title' }],
        },
      ],
    };
    const saved = await topics.save({ definition });
    assert.deepEqual(await tools.invoke('topics_get', { id: saved.id }), {
      topic: saved,
    });
    assert.equal((await topics.list())[0].viewCount, 1);
    const summaries = await tasks.list();
    assert.deepEqual(
      summaries.map((task) => task.topic?.id),
      [saved.id, saved.id],
    );
    assert.equal(
      summaries.find((task) => task.id === rawTask)?.onCollection
        ?.contentKinds[0],
      'message',
    );
    assert.equal(
      summaries.find((task) => task.id === derivedTask)?.onTable?.tableId,
      contract.id,
    );
    await assert.rejects(
      topics.save({
        definition: {
          ...definition,
          name: 'Another topic',
          taskIds: [derivedTask],
        },
      }),
      { code: 'TOPIC_TASK_ASSIGNED' },
    );
    assert.equal((await topics.list()).length, 1);
    await assert.rejects(tasks.delete(rawTask, 1), {
      code: 'TOPIC_WORKFLOW_IN_USE',
    });
    await topics.save({
      id: saved.id,
      revision: saved.revision,
      definition: { ...definition, taskIds: [derivedTask] },
    });
    await assert.rejects(
      topics.save({ id: saved.id, revision: saved.revision, definition }),
      { code: 'TOPIC_REVISION_CONFLICT' },
    );
    await tasks.delete(rawTask, 1);
    assert.deepEqual((await topics.get(saved.id)).taskIds, [derivedTask]);
  } finally {
    await db.close();
  }
});

test('published tables retain subscribers and reject accidental disconnections or cycles', async () => {
  const { db } = await setup();
  try {
    const tasks = createTaskStore(db);
    const tables = createTableService(db);
    const producer = randomUUID();
    const consumer = randomUUID();
    const replacement = randomUUID();
    const publication = workflow({
      enabled: true,
      nodes: workflow().nodes.map((node) => ({
        ...node,
        tools: ['table_rows_apply'],
        tables: [{ id: contract.id, access: 'write' }],
      })),
    });
    const closedSchema = { ...contract.schema, additionalProperties: false };
    const published = {
      ...contract,
      schema: closedSchema,
      publisherTaskId: producer,
    };
    await tasks.save(producer, publication);
    await tasks.save(replacement, publication);
    const table = await tables.save(published);
    await tasks.save(
      consumer,
      workflow({ enabled: true, onTable: { tableId: contract.id } }),
    );
    await assert.rejects(
      tables.putRow(contract.id, 'one', { title: 'Wrong publisher' }),
      { code: 'TABLE_PUBLISHER_REQUIRED' },
    );
    await assert.rejects(
      tables.applyRows(contract.id, [
        { operation: 'put', key: 'one', value: { title: 'Wrong publisher' } },
      ]),
      { code: 'TABLE_PUBLISHER_REQUIRED' },
    );
    await tables.applyRows(
      contract.id,
      [{ operation: 'put', key: 'one', value: { title: 'Pending result' } }],
      producer,
    );
    await tables.putRow(
      contract.id,
      'one',
      { title: 'Pending result' },
      producer,
    );
    await assert.rejects(tasks.save(producer, workflow(), 1), {
      code: 'TABLE_UPSTREAM_UNAVAILABLE',
    });
    await assert.rejects(tasks.save(producer, workflow({ enabled: true }), 1), {
      code: 'TABLE_UPSTREAM_UNAVAILABLE',
    });
    await assert.rejects(tasks.delete(producer, 1), {
      code: 'TABLE_UPSTREAM_UNAVAILABLE',
    });
    await assert.rejects(
      tasks.save(
        producer,
        {
          ...publication,
          onTable: { tableId: contract.id, operations: ['put'], batchSize: 5 },
        },
        1,
      ),
      { code: 'TABLE_PUBLICATION_CYCLE' },
    );
    await assert.rejects(
      tables.save(
        { ...contract, publisherTaskId: producer, schema: { type: 'object' } },
        table.revision,
      ),
      { code: 'TABLE_PUBLICATION_SCHEMA_FIXED' },
    );
    const optionalSchema = {
      ...closedSchema,
      properties: {
        ...closedSchema.properties,
        tags: { type: 'array', items: { type: 'string' } },
      },
    };
    await assert.rejects(
      tables.save(
        { ...published, schema: optionalSchema },
        table.revision,
        producer,
      ),
      { code: 'TABLE_PUBLICATION_SCHEMA_FIXED' },
    );
    const extended = await tables.save(
      { ...published, schema: optionalSchema },
      table.revision,
    );
    assert.deepEqual((await tables.getRow(contract.id, 'one'))?.value, {
      title: 'Pending result',
    });
    await tables.save(
      { ...published, schema: optionalSchema, publisherTaskId: replacement },
      extended.revision,
    );
    await tasks.delete(producer, 1);
    await assert.rejects(
      tables.putRow(contract.id, 'two', { title: 'Old publisher' }, producer),
      { code: 'TABLE_PUBLISHER_REQUIRED' },
    );
    await tables.putRow(
      contract.id,
      'two',
      { title: 'New result' },
      replacement,
    );
    assert.deepEqual(
      (await tasks.tableEvent((await tasks.get(consumer))!))?.changes.map(
        ({ key }) => key,
      ),
      ['one', 'two'],
    );
  } finally {
    await db.close();
  }
});

test('topic saves new and existing discovery tasks atomically and preserves standalone tasks when detached', async () => {
  const { db } = await setup();
  try {
    const topics = createTopicService(db);
    const research = createResearchStore(db);
    const existing = await research.save(
      undefined,
      researchTaskInput.parse({
        name: 'Independent directory',
        objective: 'Find official publications',
        mode: 'find',
      }),
    );
    const existingTopic = await topics.save({
      definition: { name: 'Legacy topic', researchTaskId: existing.id },
    });
    assert.deepEqual(existingTopic.researchTaskIds, [existing.id]);
    const tools = createPlatformTools({ topics } as PlatformServices);
    const request = {
      id: existingTopic.id,
      revision: existingTopic.revision,
      definition: { name: 'Several leads', researchTaskIds: [existing.id] },
      newResearchTasks: [
        {
          name: 'Technical',
          objective: 'Find engineering blogs',
          mode: 'find',
        },
        {
          name: 'Reports',
          objective: 'Collect official reports',
          mode: 'collect',
          enabled: true,
        },
      ],
    };
    await assert.rejects(topics.save({ ...request, revision: 999 }), {
      code: 'TOPIC_REVISION_CONFLICT',
    });
    assert.equal((await research.list()).length, 1);
    await tools.invoke('topics_save', request);
    const saved = await topics.get(existingTopic.id);
    assert.deepEqual(
      saved.researchTasks.map(({ name }) => name),
      ['Independent directory', 'Technical', 'Reports'],
    );
    assert.equal((await topics.list())[0]?.researchTaskIds.length, 3);
    await topics.save({
      id: saved.id,
      revision: saved.revision,
      definition: {
        name: saved.name,
        researchTaskIds: saved.researchTaskIds.slice(1),
      },
    });
    assert.equal((await research.get(existing.id))?.mode, 'find');
    assert.equal((await topics.get(saved.id)).researchTasks.length, 2);
  } finally {
    await db.close();
  }
});

test('topic deletion rejects stale revisions and preserves independently owned artifacts', async () => {
  const app = await setup();
  try {
    const topics = createTopicService(app.db);
    const tasks = createTaskStore(app.db);
    const research = createResearchStore(app.db);
    const discovery = await research.save(
      undefined,
      researchTaskInput.parse({
        name: 'Temporary discovery',
        objective: 'Inspect example channels',
      }),
    );
    const taskId = randomUUID();
    await tasks.save(taskId, workflow());
    const saved = await topics.save({
      definition: {
        name: 'Disposable topic',
        taskIds: [taskId],
        researchTaskIds: [discovery.id],
      },
    });
    const tools = createPlatformTools({ topics } as PlatformServices);
    await assert.rejects(
      tools.invoke('topics_delete', {
        id: saved.id,
        revision: saved.revision + 1,
      }),
      { code: 'TOPIC_REVISION_CONFLICT' },
    );
    assert.equal((await topics.get(saved.id)).name, 'Disposable topic');
    await tools.invoke('topics_delete', {
      id: saved.id,
      revision: saved.revision,
    });
    await assert.rejects(topics.get(saved.id), { code: 'TOPIC_NOT_FOUND' });
    assert.ok(await tasks.get(taskId));
    assert.ok(await research.get(discovery.id));
    for (const table of ['topic_tasks', 'topic_research_tasks'])
      assert.equal(
        (
          await app.db.query(`SELECT * FROM ${table} WHERE topic_id=$1`, [
            saved.id,
          ])
        ).rows.length,
        0,
      );
  } finally {
    await app.db.close();
  }
});

test('editable workbench pages use bounded inventories, unique bindings and native recovery', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const topics = createTopicService(app.db);
  const tools = createPlatformTools({ topics } as PlatformServices);
  for (const n of [1, 2])
    await app.engine.saveSource({
      name: 'Directory ' + n,
      type: 'custom',
      enabled: false,
      url: 'https://fixture.invalid/PRIVATE_FIXTURE',
      code: 'export default async()=>[];',
    });
  await createTaskStore(app.db).save(randomUUID(), workflow());
  for (const section of ['sources', 'research', 'tasks']) {
    const template = (await tools.invoke('topics_page_template', {
      section,
    })) as {
      name: string;
      page: { entry?: string; html: string; css: string };
    };
    const { name, page } = template;
    assert.equal(page.entry, section);
    assert.match(page.html, /data-workspace-list/);
    const current = await topics.save({ definition: { name, page } });
    assert.equal(
      (await topics.list()).find((t) => t.id === current.id)?.entry,
      section,
    );
    await assert.rejects(topics.save({ definition: { name, page } }), {
      code: 'TOPIC_REFERENCE_INVALID',
    });
    const rows = (await tools.invoke('topics_directory', {
      section,
      limit: 1,
    })) as { items: { value: { id: string } }[]; nextOffset: number | null };
    assert.doesNotMatch(
      JSON.stringify(rows),
      /PRIVATE_FIXTURE|export default|definition|config/,
    );
    assert.equal(rows.items.length, section === 'research' ? 0 : 1);
    if (section === 'sources') {
      assert.equal(rows.nextOffset, 1);
      const second = await topics.directory({
        section,
        query: 'directory',
        offset: 1,
      });
      assert.notEqual(rows.items[0].value.id, second.items[0].value.id);
      assert.equal(second.nextOffset, null);
      assert.equal(
        (await topics.directory({ section, query: '%' })).items.length,
        0,
      );
    }
    delete page.entry;
    await topics.save({
      id: current.id,
      revision: current.revision,
      definition: { name, page },
    });
    assert.ok(!(await topics.list()).some((t) => t.entry === section));
  }
  await assert.rejects(
    tools.invoke('topics_directory', { section: 'secrets' }),
    { code: 'INVALID_ARGUMENT' },
  );
});

test('topics survive removal of discovery without dropping dormant links or requiring its storage',async t=>{
  const {db}=await setup();
  t.after(()=>db.close());
  const {openApplications}=await import('../src/applications/catalog.ts');
  const apps=await openApplications(db);
  const topics=createTopicService(db,apps);
  const original=await topics.save({definition:{name:'Original'},newResearchTasks:[{name:'Custom search',mode:'find',objective:'Find publications'}]});
  await apps.change({id:'research',action:'uninstall',revision:1});
  await db.exec('ALTER TABLE research_tasks RENAME TO detached_research_tasks');
  const read=await topics.get(original.id);
  assert.deepEqual(read.researchTaskIds,original.researchTaskIds);
  assert.deepEqual(read.researchTasks,[]);
  const edit=await topics.save({id:read.id,revision:read.revision,definition:{name:'Updated'}});
  assert.deepEqual(edit.researchTaskIds,read.researchTaskIds);
  await assert.rejects(topics.save({definition:{name:'Unapproved',researchTaskIds:read.researchTaskIds}}),{code:'APPLICATION_DISABLED'});
  const other=await topics.save({definition:{name:'No links'}});
  assert.equal((await topics.get(other.id)).name,'No links');
  await db.exec('ALTER TABLE detached_research_tasks RENAME TO research_tasks');
  await apps.change({id:'research',action:'install',revision:2});
  assert.deepEqual((await topics.get(read.id)).researchTasks,original.researchTasks);
});

test('a topic template change applies only to future drafts and cannot redirect their entry', async (t) => {
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { fixturePolicy } = await import('./helpers.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const app = await setup();
  t.after(() => app.db.close());
  const topics = createTopicService(app.db);
  const policies = createPolicies(app.settingsStore, fixtureExecute, fixturePolicy);
  const tools = createPlatformTools({ topics, policies } as PlatformServices);
  const sample = { section: 'tasks', language: 'en' };
  const draft = () => tools.invoke('topics_page_template', sample) as Promise<{
    name: string;
    page: { html: string; css: string; entry: string };
    recovery: string;
  }>;
  const before = await draft();
  assert.match(before.page.html, /data-workspace-list="tasks"/);
  const saved = await topics.save({ definition: { name: before.name, page: before.page } });
  const id = 'topics-page';
  const code = "export default () => ({ name:'Orders', html:'<main>Orders</main>', css:'' })";
  const trial = { id, code, sample };
  const { hash } = await tools.invoke('settings_policy_preview', { trial }) as {hash:string};
  const operation = { action:'save', trial, expectedRevision:null, expectedHash:hash };
  await tools.invoke('settings_policy_change', { operation });
  const after = await draft();
  assert.equal(after.name, 'Orders');
  assert.equal(after.page.entry, 'tasks');
  assert.equal(after.recovery, '#tasks');
  assert.equal((await topics.get(saved.id))?.page?.html, before.page.html);
  await assert.rejects(tools.invoke('settings_policy_change', { operation }), /POLICY_CHANGED|已改变/);
  await assert.rejects(policies.preview({ ...trial, code:code.replace("name:", "entry:'sources',name:") }), {code:'POLICY_INVALID'});
});
