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
    assert.equal((content.match(/<item>/g) ?? []).length, 2);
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
    await assert.rejects(tasks.delete(rawTask), {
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
    await tasks.delete(rawTask);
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
    const published = { ...contract, schema: closedSchema, publisherTaskId: producer };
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
    await assert.rejects(tasks.delete(producer), {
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
      properties: { ...closedSchema.properties, tags: { type: 'array', items: { type: 'string' } } },
    };
    await assert.rejects(
      tables.save({ ...published, schema: optionalSchema }, table.revision, producer),
      { code: 'TABLE_PUBLICATION_SCHEMA_FIXED' },
    );
    const extended = await tables.save({ ...published, schema: optionalSchema }, table.revision);
    assert.deepEqual((await tables.getRow(contract.id, 'one'))?.value, { title: 'Pending result' });
    await tables.save(
      { ...published, schema: optionalSchema, publisherTaskId: replacement },
      extended.revision,
    );
    await tasks.delete(producer);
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
