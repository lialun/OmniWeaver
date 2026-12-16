import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createResearchStore } from '../src/persistence/research-store.ts';
import { researchTaskInput } from '../src/research/contracts.ts';
import { setup } from './helpers.ts';
import {createTaskStore} from '../src/persistence/task-store.ts';
import {taskDefinitionSchema} from '../src/tasks/contracts.ts';
import { createTableService } from '../src/tables/service.ts';
import { createApiServer } from '../src/http/server.ts';
import type { ApiDependencies } from '../src/http/server.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
const definition = {
  id: 'measurements',
  title: '观测记录',
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      amount: { type: 'number', minimum: 0 },
    },
    required: ['name', 'amount'],
    additionalProperties: false,
  },
};

test('empty table deletion requires the current revision and rejects every declared reference', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  const table = await tables.save(definition);
  try {
    await assert.rejects(tables.delete(table.id, 2), {
      code: 'TABLE_REVISION_CONFLICT',
    });
    await tables.putRow(table.id, 'one', { name: 'sensor', amount: 1 });
    await assert.rejects(tables.delete(table.id, 1), {
      code: 'TABLE_NOT_EMPTY',
    });
    await tables.deleteRow(table.id, 'one');
    const taskId = randomUUID();
    for (const reference of [
      { onTable: { tableId: table.id } },
      { nodes: [{ tables: [{ id: table.id, access: 'read' }] }] },
      { dataFlow: { inputs: [table.id] } },
      { dataFlow: { outputs: [table.id] } },
    ]) {
      await db.query(
        'INSERT INTO processing_tasks(id,definition) VALUES($1,$2::jsonb)',
        [taskId, JSON.stringify({ enabled: false, ...reference })],
      );
      await assert.rejects(tables.delete(table.id, 1), {
        code: 'TABLE_IN_USE',
      });
      await db.query('DELETE FROM processing_tasks WHERE id=$1', [taskId]);
    }
    for (const view of [
      { tableId: table.id },
      {
        tableId: 'other_table',
        reader: { catalog: { info: { tableId: table.id } } },
      },
    ]) {
      const topicId = randomUUID();
      await db.query(
        "INSERT INTO topics(id,name,views) VALUES($1,'fixture',$2::jsonb)",
        [topicId, JSON.stringify([view])],
      );
      await assert.rejects(tables.delete(table.id, 1), {
        code: 'TABLE_IN_USE',
      });
      await db.query('DELETE FROM topics WHERE id=$1', [topicId]);
    }
    const research = createResearchStore(db);
    const task = await research.save(
      undefined,
      researchTaskInput.parse({
        name: 'Table context',
        objective: 'Inspect records',
        contextTables: [table.id],
      }),
    );
    await assert.rejects(tables.delete(table.id, 1), { code: 'TABLE_IN_USE' });
    await research.update(task.id, { contextTables: [] },task.revision);
    await db.query(
      "INSERT INTO processing_tasks(id,definition) VALUES($1,'{}')",
      [taskId],
    );
    const published = await tables.save(
      { ...definition, publisherTaskId: taskId },
      1,
    );
    await assert.rejects(tables.delete(table.id, published.revision), {
      code: 'TABLE_IN_USE',
    });
    const released = await tables.save(definition, published.revision);
    const runId = randomUUID();
    await db.query(
      `INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps)
      VALUES($1,$2,1,$3::jsonb,$4,'manual','null','[]')`,
      [
        runId,
        taskId,
        JSON.stringify({ nodes: [{ tables: [{ id: table.id }] }] }),
        randomUUID(),
      ],
    );
    await assert.rejects(tables.delete(table.id, released.revision), {
      code: 'TABLE_IN_USE',
    });
    await db.query(
      "UPDATE processing_runs SET status='succeeded' WHERE id=$1",
      [runId],
    );
    const tools = createPlatformTools({ tables } as PlatformServices);
    await assert.rejects(
      tools.invoke(
        'tables_delete',
        { tableId: table.id, revision: released.revision },
        {
          authInfo: { clientId: 'task:fixture' },
          tableGrants: [{ id: table.id, access: 'manage' }],
        },
      ),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    assert.deepEqual(
      await tools.invoke('tables_delete', {
        tableId: table.id,
        revision: released.revision,
      }),
      { deleted: true },
    );
    await assert.rejects(tables.get(table.id), { code: 'TABLE_NOT_FOUND' });
    assert.equal(
      (
        await db.query('SELECT * FROM data_changes WHERE table_id=$1', [
          table.id,
        ])
      ).rows.length,
      0,
    );
    assert.equal(
      (await db.query('SELECT * FROM processing_runs WHERE id=$1', [runId]))
        .rows.length,
      1,
    );
    await assert.rejects(
      research.update(task.id, { contextTables: [table.id] },task.revision+1),
      { code: 'TABLE_NOT_FOUND' },
    );
    await assert.rejects(
      research.save(
        undefined,
        researchTaskInput.parse({
          name: 'Missing',
          objective: 'Check',
          contextTables: [table.id],
        }),
      ),
      { code: 'TABLE_NOT_FOUND' },
    );
    await tables.save(definition);
    assert.deepEqual((await tables.rows({ tableId: table.id })).items, []);
  } finally {
    await db.close();
  }
});

test('text recall ranks across rows and counts aliases and repeated events once', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  try {
    await tables.save({ id: 'reports', title: 'Reports', schema: { type: 'object' } });
    const put = (key: string, event: string, title: string, date = '2026-05-09') =>
      tables.putRow('reports', key, { event, title, date, ignored: '12 ferries' });
    await put('unrelated', 'other', '滨海市就渡轮涨价征求意见');
    await put('paraphrase', 'ferry', 'Coastal City approved 12 ferries');
    await put('duplicate', 'ferry', '滨海市 Coastal City 增开 12 班');
    await put('stale', 'stale', 'Coastal City approved 12 ferries', '2026-04-02');
    const query = {
      tableId: 'reports', fields: ['title'], select: ['event', 'title'],
      groups: [['滨海市', 'coastal city'], ['12 ferries', '12 班']],
      window: { field: 'date', from: '2026-05-01', through: '2026-05-31' },
      groupBy: 'event',
    };
    const { items } = await tables.searchText(query);
    assert.deepEqual(items.map(({ score, fields }) => [score, fields]), [
      [2, { event: 'ferry', title: '滨海市 Coastal City 增开 12 班' }],
      [1, { event: 'other', title: '滨海市就渡轮涨价征求意见' }],
    ]);
    const tools = createPlatformTools({ tables } as PlatformServices);
    await assert.rejects(
      tools.invoke('table_rows_text_search', query, { authInfo: { clientId: 'task:fixture' } }),
      { code: 'TASK_RESOURCE_DENIED' },
    );
  } finally {
    await db.close();
  }
});

test('table metadata edits avoid row scans while changed schemas still validate retained data', async () => {
  const { db } = await setup();
  let scans = 0;
  const tables = createTableService({
    ...db,
    transaction: (fn) =>
      db.transaction((tx) =>
        fn({
          ...tx,
          query(sql, params) {
            if (sql.includes('FROM data_rows')) scans++;
            return tx.query(sql, params);
          },
        }),
      ),
  });
  try {
    await tables.save(definition);
    await tables.putRow(definition.id, 'one', { name: 'original', amount: 5 });
    scans = 0;
    const metadata = {
      ...definition,
      title: 'Renamed',
      description: 'Updated description',
    };
    await tables.save(metadata, 1);
    assert.equal(
      scans,
      0,
      'unchanged schemas reuse the validated row contract',
    );
    await assert.rejects(
      tables.save(
        {
          ...metadata,
          schema: {
            ...definition.schema,
            properties: {
              ...definition.schema.properties,
              amount: { type: 'number', maximum: 1 },
            },
          },
        },
        2,
      ),
      { code: 'TABLE_SCHEMA_CONFLICT' },
    );
    assert.ok(scans > 0);
    assert.equal((await tables.get(definition.id)).revision, 2);
    assert.deepEqual((await tables.getRow(definition.id, 'one'))!.value, {
      name: 'original',
      amount: 5,
    });
  } finally {
    await db.close();
  }
});

test('vector search scopes candidates by space and grants, then ranks by cosine', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  const space = 'a'.repeat(64);
  try {
    await tables.save({ id: 'vectors', title: 'Vectors', schema: { type: 'object' } });
    for (const [key, embedding, embeddingSpace] of [
      ['similar', [2, 1], space],
      ['opposite', [-1, 0], space],
      ['other-space', [1, 0], 'b'.repeat(64)],
      ['invalid', [0, 0], space],
    ] as const) {
      await tables.putRow('vectors', key, { embedding, embeddingSpace, group: 'test' });
    }
    const query = { tableId: 'vectors', vector: [1, 0], space, where: { group: 'test' } };
    const tools = createPlatformTools({ tables } as PlatformServices);
    assert.deepEqual(
      await tools.invoke('table_rows_counts', {
        tableId: 'vectors',
        where: { group: 'test' },
        fields: ['embeddingSpace', 'group', 'missing'],
      }),
      { total: 4, distinct: { embeddingSpace: 2, group: 1, missing: 0 } },
    );
    await assert.rejects(
      tools.invoke('table_rows_counts', {
        tableId: 'vectors',
        fields: ['group'],
      }, { authInfo: { clientId: 'task:fixture' } }),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    await assert.rejects(
      tools.invoke('table_rows_vector_search', query, { authInfo: { clientId: 'task:fixture' } }),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    const result = await tables.searchVectors(query);
    assert.equal(result.compared, 2);
    assert.deepEqual(result.items.map(({ key }) => key), ['similar', 'opposite']);
    assert.equal(result.items[1].score, -1);
    assert.equal(result.truncated, false);
  } finally {
    await db.close();
  }
});

test('logical tables enforce schemas/revisions, preserve records and emit only committed changes', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    const table = await tables.save(definition);
    assert.equal(table.revision, 1);
    const first = await tables.putRow(table.id, 'one', {
      name: 'sensor',
      amount: 2,
    });
    assert.equal(first.version, '1');
    const same = await tables.putRow(table.id, 'one', {
      amount: 2,
      name: 'sensor',
    });
    assert.equal(same.version, '1');
    assert.equal(
      (await app.db.query('SELECT * FROM data_changes')).rows.length,
      1,
    );
    await assert.rejects(
      tables.putRow(table.id, 'bad', { name: 'sensitive-fixture', amount: -1 }),
      { code: 'DATA_ROW_INVALID' },
    );
    await assert.rejects(
      tables.save(
        {
          ...definition,
          schema: {
            ...definition.schema,
            properties: {
              ...definition.schema.properties,
              amount: { type: 'integer', minimum: 3 },
            },
          },
        },
        1,
      ),
      { code: 'TABLE_SCHEMA_CONFLICT' },
    );
    assert.equal((await tables.get(table.id)).revision, 1);
    const next = await tables.save({ ...definition, title: '新版记录' }, 1);
    assert.equal(next.revision, 2);
    await assert.rejects(tables.save(definition, 1), {
      code: 'TABLE_REVISION_CONFLICT',
    });
    await assert.rejects(
      tables.save(
        { ...definition, schema: { type: 'object', unsupported: true } },
        2,
      ),
      { code: 'DATA_SCHEMA_INVALID' },
    );
    await assert.rejects(
      tables.save(
        {
          ...definition,
          schema: {
            type: 'object',
            properties: { name: { $ref: 'https://example.com/schema' } },
          },
        },
        2,
      ),
      { code: 'DATA_SCHEMA_INVALID' },
    );
    assert.equal(
      (await tables.rows({ tableId: table.id, where: { amount: 2 } })).items
        .length,
      1,
    );
    await tables.putRow(table.id, 'one', { name: 'sensor', amount: 4 });
    assert.equal((await tables.getRow(table.id, 'one'))!.version, '2');
    assert.equal((await tables.deleteRow(table.id, 'one')).deleted, true);
    assert.equal((await tables.deleteRow(table.id, 'one')).deleted, false);
    const changes = (
      await app.db.query('SELECT * FROM data_changes ORDER BY sequence')
    ).rows;
    assert.deepEqual(
      changes.map((c) => c.operation),
      ['put', 'put', 'delete'],
    );
    assert.deepEqual(changes[2].value, { name: 'sensor', amount: 4 });
    assert.equal(await tables.getRow(table.id, 'one'), null);
    await assert.rejects(tables.save({ ...definition, id: 'unsafe;drop' }));
  } finally {
    await app.db.close();
  }
});
test('row metadata ordering is explicit, stable and independent of same-named business fields', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    const table = await tables.save({
      ...definition,
      schema: {
        ...definition.schema,
        properties: {
          ...definition.schema.properties,
          updatedAt: { type: 'string' },
        },
      },
    });
    await tables.putRow(table.id, 'a', {
      name: 'old',
      amount: 1,
      updatedAt: 'z',
    });
    await tables.putRow(table.id, 'z', {
      name: 'new',
      amount: 2,
      updatedAt: 'a',
    });
    const valueOrder = await tables.rows({
      tableId: table.id,
      orderBy: { field: 'updatedAt', direction: 'desc' },
    });
    assert.deepEqual(
      valueOrder.items.map((row) => row.key),
      ['a', 'z'],
    );
    const recent = {
      tableId: table.id,
      orderBy: { scope: 'row', field: 'updatedAt', direction: 'desc' },
    };
    assert.deepEqual(
      (await tables.rows(recent)).items.map((row) => row.key),
      ['z', 'a'],
    );
    await app.db.query('UPDATE data_rows SET updated_at=$2 WHERE table_id=$1', [
      table.id,
      '2026-01-01T00:00:00.000Z',
    ]);
    assert.deepEqual(
      (await tables.rows(recent)).items.map((row) => row.key),
      ['a', 'z'],
    );
    const page = await tables.rows({
      ...recent,
      limit: 1,
      offset: 1,
      includeTotal: true,
    });
    assert.equal(page.total, 2);
    assert.deepEqual(
      page.items.map((row) => row.key),
      ['z'],
    );
    await tables.putRow(table.id, 'a', {
      name: 'changed',
      amount: 3,
      updatedAt: 'z',
    });
    assert.equal((await tables.rows(recent)).items[0]!.key, 'a');
    await assert.rejects(
      tables.rows({
        ...recent,
        orderBy: { scope: 'row', field: 'content_hash' },
      }),
    );
    await assert.rejects(
      tables.rows({
        ...recent,
        orderBy: {
          scope: 'row',
          field: 'updated_at DESC; DROP TABLE data_rows',
        },
      }),
    );
    assert.equal((await tables.rows({ tableId: table.id })).items.length, 2);
  } finally {
    await app.db.close();
  }
});

test('row batches are atomic, bounded and idempotent, including committed deletion snapshots', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    await tables.save(definition);
    await tables.putRow(definition.id, 'old', { name: 'old', amount: 1 });
    const operations = [
      { operation: 'put', key: 'one', value: { name: 'one', amount: 2 } },
      { operation: 'delete', key: 'old' },
      { operation: 'delete', key: 'missing' },
    ];
    await assert.rejects(
      tables.applyRows(definition.id, [
        ...operations,
        {
          operation: 'put',
          key: 'invalid',
          value: { name: 'bad', amount: -1 },
        },
      ]),
      { code: 'DATA_ROW_INVALID' },
    );
    assert.equal(await tables.getRow(definition.id, 'one'), null);
    assert.ok(await tables.getRow(definition.id, 'old'));
    assert.equal(
      (await app.db.query('SELECT * FROM data_changes')).rows.length,
      1,
    );
    assert.deepEqual(
      (await tables.applyRows(definition.id, operations)).items,
      [
        { key: 'one', operation: 'put', changed: true },
        { key: 'old', operation: 'delete', changed: true },
        { key: 'missing', operation: 'delete', changed: false },
      ],
    );
    const before = await tables.getRow(definition.id, 'one');
    assert.ok(
      (await tables.applyRows(definition.id, operations)).items.every(
        ({ changed }) => !changed,
      ),
    );
    assert.deepEqual(await tables.getRow(definition.id, 'one'), before);
    const changes = (
      await app.db.query(
        'SELECT operation,key,value FROM data_changes ORDER BY sequence',
      )
    ).rows;
    assert.deepEqual(changes, [
      { operation: 'put', key: 'old', value: { name: 'old', amount: 1 } },
      { operation: 'put', key: 'one', value: { name: 'one', amount: 2 } },
      { operation: 'delete', key: 'old', value: { name: 'old', amount: 1 } },
    ]);
    await tables.putRow(definition.id, 'one', {
      name: 'newer input',
      amount: 2,
    });
    await assert.rejects(
      tables.applyRows(definition.id, [
        { operation: 'delete', key: 'one', ifVersion: before!.version },
        {
          operation: 'put',
          key: 'not-committed',
          value: { name: 'blocked', amount: 1 },
        },
      ]),
      { code: 'DATA_ROW_VERSION_CONFLICT' },
    );
    assert.equal(await tables.getRow(definition.id, 'not-committed'), null);
    assert.ok(await tables.getRow(definition.id, 'one'));
    await assert.rejects(
      tables.applyRows(definition.id, [
        { operation: 'delete', key: 'absent', ifVersion: '1' },
      ]),
      { code: 'DATA_ROW_VERSION_CONFLICT' },
    );
    const current = (await tables.getRow(definition.id, 'one'))!;
    assert.deepEqual(
      await tables.applyRows(definition.id, [
        {
          operation: 'put',
          key: 'one',
          ifVersion: current.version,
          value: current.value,
        },
      ]),
      { items: [{ key: 'one', operation: 'put', changed: false }] },
    );
    await assert.rejects(tables.applyRows(definition.id, []));
    await assert.rejects(
      tables.applyRows(definition.id, [...operations, operations[0]]),
    );
    await assert.rejects(
      tables.applyRows(
        definition.id,
        Array.from({ length: 101 }, (_, i) => ({
          operation: 'delete',
          key: String(i),
        })),
      ),
    );
    await assert.rejects(
      tables.applyRows(definition.id, [
        {
          operation: 'put',
          key: 'large',
          value: { name: 'x'.repeat(262144), amount: 1 },
        },
      ]),
      { code: 'DATA_ROW_LIMIT' },
    );
    await assert.rejects(
      tables.applyRows(
        definition.id,
        Array.from({ length: 18 }, (_, i) => ({
          operation: 'put',
          key: String(i),
          value: { name: 'x'.repeat(250000), amount: 1 },
        })),
      ),
      { code: 'DATA_ROW_LIMIT' },
    );
    assert.equal(
      (await tables.rows({ tableId: definition.id })).items.length,
      1,
    );
  } finally {
    await app.db.close();
  }
});

test('the same AI table tools enforce task grants, including runtime creation and schema administration', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  const tools = createPlatformTools({ tables } as PlatformServices);
  try {
    await tools.invoke('tables_save', { definition });
    const ctx = {
      authInfo: { clientId: 'task:fixture' },
      tableGrants: [{ id: definition.id, access: 'read' as const }],
    };
    await tools.invoke('tables_get', { tableId: definition.id }, ctx);
    await assert.rejects(
      tools.invoke(
        'table_rows_apply',
        {
          tableId: definition.id,
          operations: [{ operation: 'delete', key: 'x' }],
        },
        ctx,
      ),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    await assert.rejects(
      tools.invoke(
        'table_rows_put',
        {
          tableId: definition.id,
          key: 'x',
          value: { name: 'test', amount: 1 },
        },
        ctx,
      ),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    await assert.rejects(
      tools.invoke(
        'tables_save',
        { definition: { ...definition, id: 'another' } },
        ctx,
      ),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    const creator = {
      authInfo: { clientId: 'task:creator' },
      tableGrants: [],
      createTables: true,
    };
    await tools.invoke(
      'tables_save',
      { definition: { ...definition, id: 'created' } },
      creator,
    );
    await tools.invoke(
      'table_rows_put',
      { tableId: 'created', key: 'x', value: { name: 'test', amount: 1 } },
      creator,
    );
    const list = (await tools.invoke('tables_list', {}, creator)) as {
      items: { id: string }[];
    };
    assert.deepEqual(
      list.items.map((t) => t.id),
      ['created'],
    );
    await assert.rejects(
      tools.invoke('tables_save', { definition, revision: 1 }, creator),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    await assert.rejects(
      tools.invoke('tables_get', { tableId: definition.id }, creator),
      { code: 'TASK_RESOURCE_DENIED' },
    );
  } finally {
    await app.db.close();
  }
});

test('HTTP and external MCP provision and use the same structured table', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  const token = 'tables-test-owner-token-123456789';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    dependencies: { tables } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const mcp = createOmniMcpServer({ tables } as PlatformServices);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  const client = new Client({ name: 'table-fixture', version: '1' });
  await client.connect(a);
  const request = (path: string, method = 'GET', value?: unknown) =>
    fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  try {
    assert.equal((await fetch(origin + '/api/tables')).status, 401);
    const created = await client.callTool({
      name: 'tables_save',
      arguments: { definition },
    });
    assert.ok(!created.isError);
    assert.equal(
      (await (await request('/api/tables')).json()).items[0].id,
      definition.id,
    );
    assert.equal(
      (
        await request('/api/tables/' + definition.id + '/rows', 'PUT', {
          key: 'one',
          value: { name: 'test', amount: 3 },
        })
      ).status,
      200,
    );
    const row = await client.callTool({
      name: 'table_rows_get',
      arguments: { tableId: definition.id, key: 'one' },
    });
    assert.match(JSON.stringify(row), /test/);
    for (const [key, name, amount] of [
      ['earlier', 'older', 2],
      ['later', 'newer', 12],
      ['blank', ' ', 30],
    ] as const) {
      await tables.putRow(definition.id, key, { name, amount });
    }
    const params =
      'requiredField=name&sortField=amount&sortDirection=desc&limit=2';
    const page = await (
      await request('/api/tables/' + definition.id + '/rows?' + params)
    ).json();
    assert.deepEqual(
      page.items.map((item: { key: string }) => item.key),
      ['later', 'one'],
    );
    assert.equal(page.nextOffset, 2);
    assert.equal(page.total, undefined);
    const count = await (
      await request(
        '/api/tables/' +
          definition.id +
          '/rows?' +
          params +
          '&includeTotal=true',
      )
    ).json();
    assert.equal(count.total, 3);
    const pastEnd = await (
      await request(
        '/api/tables/' +
          definition.id +
          '/rows?' +
          params +
          '&includeTotal=true&offset=5',
      )
    ).json();
    assert.deepEqual(pastEnd, { items: [], nextOffset: null, total: 3 });
    const ordered = await client.callTool({
      name: 'table_rows_list',
      arguments: {
        tableId: definition.id,
        requiredField: 'name',
        orderBy: { field: 'amount', direction: 'desc' },
        offset: 2,
        includeTotal: true,
      },
    });
    const result = ordered.structuredContent as {
      items: { key: string }[];
      total: number;
    };
    assert.deepEqual(
      result.items.map((item) => item.key),
      ['earlier'],
    );
    assert.equal(result.total, 3);
    await tables.putRow(definition.id, 'earlier', {
      name: 'updated',
      amount: 2,
    });
    const metadataPage = await (
      await request(
        '/api/tables/' +
          definition.id +
          '/rows?requiredField=name&sortField=updatedAt&sortScope=row&sortDirection=desc&includeTotal=true',
      )
    ).json();
    assert.deepEqual(
      metadataPage.items.map((item: { key: string }) => item.key),
      ['earlier', 'later', 'one'],
    );
    assert.equal(metadataPage.total, 3);
    const metadataTool = await client.callTool({
      name: 'table_rows_list',
      arguments: {
        tableId: definition.id,
        requiredField: 'name',
        orderBy: { scope: 'row', field: 'updatedAt', direction: 'desc' },
        includeTotal: true,
      },
    });
    assert.deepEqual(metadataTool.structuredContent, metadataPage);
    assert.equal(
      (
        await request(
          '/api/tables/' +
            definition.id +
            '/rows?sortScope=row&sortField=content_hash',
        )
      ).status,
      400,
    );
    const batch = await client.callTool({
      name: 'table_rows_apply',
      arguments: {
        tableId: definition.id,
        operations: [
          {
            operation: 'put',
            key: 'batch-one',
            value: { name: 'batch', amount: 1 },
          },
          {
            operation: 'put',
            key: 'batch-two',
            value: { name: 'batch', amount: 2 },
          },
        ],
      },
    });
    assert.deepEqual(batch.structuredContent, {
      items: [
        { key: 'batch-one', operation: 'put', changed: true },
        { key: 'batch-two', operation: 'put', changed: true },
      ],
    });
    const batchReply = await request(
      '/api/tables/' + definition.id + '/rows',
      'POST',
      {
        operations: [
          { operation: 'delete', key: 'batch-one' },
          {
            operation: 'put',
            key: 'batch-two',
            value: { name: 'changed', amount: 3 },
          },
        ],
      },
    );
    assert.equal(batchReply.status, 200);
    assert.deepEqual(await batchReply.json(), {
      items: [
        { key: 'batch-one', operation: 'delete', changed: true },
        { key: 'batch-two', operation: 'put', changed: true },
      ],
    });
    assert.equal(await tables.getRow(definition.id, 'batch-one'), null);
    assert.equal(
      (
        (await tables.getRow(definition.id, 'batch-two'))!.value as {
          name: string;
        }
      ).name,
      'changed',
    );
    const invalidBatch = await request(
      '/api/tables/' + definition.id + '/rows',
      'POST',
      {
        operations: [
          { operation: 'delete', key: 'batch-two' },
          { operation: 'put', key: 'bad', value: { amount: -1 } },
        ],
      },
    );
    assert.equal(invalidBatch.status, 400);
    assert.ok(await tables.getRow(definition.id, 'batch-two'));
    const largerBatch = await request(
      '/api/tables/' + definition.id + '/rows',
      'POST',
      {
        operations: ['large-one', 'large-two'].map((key) => ({
          operation: 'put',
          key,
          value: { name: 'x'.repeat(160000), amount: 1 },
        })),
      },
    );
    assert.equal(
      largerBatch.status,
      200,
      'batch transport admits several individually bounded rows',
    );
    assert.equal((await largerBatch.json()).items.length, 2);
    assert.equal(
      (await request('/api/tables/' + definition.id + '/rows?where=bad'))
        .status,
      400,
    );
    assert.equal(
      (
        await request('/api/tables/' + definition.id + '/rows', 'PUT', {
          key: 'bad',
          value: { amount: -1 },
        })
      ).status,
      400,
    );
    const updated = await client.callTool({
      name: 'tables_save',
      arguments: {
        definition: { ...definition, title: '更新名称' },
        revision: 1,
      },
    });
    assert.ok(!updated.isError);
    assert.equal(
      (await (await request('/api/tables/' + definition.id)).json()).table
        .revision,
      2,
    );
    assert.equal((await request('/api/tables/' + definition.id, 'DELETE', { revision: 2 })).status, 409);
    for (const id of ['http_cleanup', 'mcp_cleanup'])
      await tables.save({ ...definition, id });
    assert.equal((await request('/api/tables/http_cleanup', 'DELETE', { revision: 2 })).status, 409);
    assert.equal((await request('/api/tables/http_cleanup', 'DELETE', { revision: 1 })).status, 200);
    const removed = await client.callTool({ name: 'tables_delete', arguments: { tableId: 'mcp_cleanup', revision: 1 } });
    assert.deepEqual(removed.structuredContent, { deleted: true });
    assert.equal((await request('/api/tables/mcp_cleanup')).status, 404);
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('bounded HTTP tool forwards cancellation and preserves status without exposing cookie metadata', async () => {
  let called = false;
  const signal = new AbortController().signal;
  const services: Partial<PlatformServices> = {
    taskRequest: async (url, input, received) => {
      called = true;
      assert.equal(received, signal);
      assert.equal(input.method, 'POST');
      return {
        status: 422,
        url,
        headers: { 'content-type': 'application/json', 'set-cookie': 'hidden' },
        setCookies: ['hidden'],
        body: Buffer.from('{"error":"invalid"}'),
      };
    },
  };
  const tools = createPlatformTools(services as PlatformServices);
  const value = (await tools.invoke(
    'http_request',
    { url: 'https://example.com', method: 'POST', body: '{}' },
    { signal },
  )) as { status: number; headers: Record<string, string> };
  assert.equal(value.status, 422);
  assert.equal(value.headers['set-cookie'], undefined);
  called = false;
  await assert.rejects(
    tools.invoke('http_request', {
      url: 'https://example.com',
      headers: { Authorization: 'Bearer hidden' },
    }),
    { code: 'HTTP_HEADER_DENIED' },
  );
  assert.equal(called, false);
});

test('malformed schema keywords cannot silently weaken row validation', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    for (const schema of [
      { type: 'object', required: 'name' },
      {
        type: 'object',
        properties: { name: { type: 'string', minLength: -1 } },
      },
      {
        type: 'object',
        properties: { amount: { type: 'number', minimum: 'zero' } },
      },
      { type: 'object', properties: { bad: { type: null } } },
    ])
      await assert.rejects(tables.save({ ...definition, schema }), {
        code: 'DATA_SCHEMA_INVALID',
      });
  } finally {
    await app.db.close();
  }
});

test('ordinary values columns round-trip through table storage without becoming login inputs', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    await tables.save({
      id: 'series',
      title: '序列',
      schema: {
        type: 'object',
        properties: { values: { type: 'array', items: { type: 'number' } } },
        required: ['values'],
        additionalProperties: false,
      },
    });
    await tables.putRow('series', 'one', { values: [1, 2, 3] });
    assert.deepEqual((await tables.getRow('series', 'one'))!.value, {
      values: [1, 2, 3],
    });
  } finally {
    await app.db.close();
  }
});

test('managed HTTP enforces task connection, request scope and public projections', async () => {
  const id = '00000000-0000-4000-8000-000000000055';
  let calls = 0;
  const connection = {
    id,
    useProxy: true,
    policy: {
      network: [
        {
          id: 'write',
          origin: 'https://service.example',
          pathPrefix: '/messages',
          methods: ['POST'],
          publicResponsePaths: ['/code', '/data'],
        },
      ],
    },
    credentialTargets: [{ secretName: 'session', format: 'secret' }],
  };
  const services = {
    taskRequest: async () => {
      throw new Error('wrong route');
    },
    taskRequestForConnection: async (proxy: boolean) => {
      assert.equal(proxy, true);
      return async (
        url: string,
        input: { headers: Record<string, string>; maxRedirects?: number },
      ) => {
        calls++;
        assert.equal(input.headers.authorization, 'Bearer fixture-private');
        assert.equal(input.maxRedirects, 0);
        return {
          url,
          status: 200,
          headers: { 'content-type': 'application/json', 'x-secret': 'hidden' },
          setCookies: [],
          body: Buffer.from(
            JSON.stringify({
              code: 0,
              data: {
                id: 'message-1',
                access_token: 'nested-secret',
                echo: 'fixture-private',
              },
              private: 'hidden',
            }),
          ),
        };
      };
    },
    authStore: { getConnection: async () => connection },
    auth: { resolveCredential: async () => 'fixture-private' },
  } as unknown as PlatformServices;
  const tools = createPlatformTools(services);
  const input = {
    url: 'https://service.example/messages',
    method: 'POST',
    auth: { connectionId: id, grant: 'write', secretName: 'session' },
  };
  const context = {
    taskRun: { taskId: id, id, itemIds: [] },
    httpAuthConnectionIds: [id],
  };
  const result = (await tools.invoke('http_request', input, context)) as {
    body: string;
    headers: Record<string, string>;
  };
  assert.deepEqual(JSON.parse(result.body), {
    '/code': 0,
    '/data': {
      id: 'message-1',
      access_token: '[redacted]',
      echo: '[redacted]',
    },
  });
  assert.equal(result.headers['x-secret'], undefined);
  for (const bad of [
    { ...input, url: 'https://other.example/messages' },
    { ...input, url: 'https://service.example/messages-extra' },
    { ...input, method: 'GET' },
    { ...input, maxRedirects: 1 },
  ])
    await assert.rejects(tools.invoke('http_request', bad, context), {
      code: 'AUTH_REQUEST_DENIED',
    });
  await assert.rejects(
    tools.invoke('http_request', input, {
      ...context,
      httpAuthConnectionIds: [],
    }),
    { code: 'TASK_RESOURCE_DENIED' },
  );
  assert.equal(calls, 1);
});

test('related table writes commit with input versions, projections and all-or-nothing validation', async () => {
  const app = await setup();
  const tables = createTableService(app.db);
  try {
    await tables.save(definition);
    await tables.save({
      id: 'relations',
      title: 'Relations',
      schema: { type: 'object' },
    });
    const first = await tables.putRow(definition.id, 'sample', {
      name: 'before',
      amount: 2,
    });
    const changesBefore = (
      await app.db.query('SELECT count(*)::int AS total FROM data_changes')
    ).rows[0].total;
    await assert.rejects(
      tables.commitRows({
        batches: [
          {
            tableId: 'relations',
            operations: [
              { operation: 'put', key: 'pending', value: { link: 'sample' } },
            ],
          },
          {
            tableId: definition.id,
            operations: [
              {
                operation: 'put',
                key: 'sample',
                ifVersion: first.version,
                value: { name: 'invalid', amount: -1 },
              },
            ],
          },
        ],
      }),
      { code: 'DATA_ROW_INVALID' },
    );
    assert.equal(await tables.getRow('relations', 'pending'), null);
    assert.equal(
      (await app.db.query('SELECT count(*)::int AS total FROM data_changes'))
        .rows[0].total,
      changesBefore,
    );
    await assert.rejects(
      tables.commitRows({
        sourceVersions: [{ id: randomUUID(), contentHash: 'a'.repeat(64) }],
        batches: [
          {
            tableId: 'relations',
            operations: [{ operation: 'put', key: 'pending', value: {} }],
          },
        ],
      }),
      { code: 'ITEM_VERSION_CONFLICT' },
    );
    const result = await tables.commitRows({
      batches: [
        {
          tableId: definition.id,
          operations: [
            {
              operation: 'put',
              key: 'sample',
              ifVersion: first.version,
              value: { name: 'after', amount: 3 },
            },
          ],
        },
        {
          tableId: 'relations',
          operations: [
            {
              operation: 'put',
              key: 'linked',
              value: { link: 'sample', embedding: [1, 0] },
            },
          ],
        },
      ],
    });
    assert.equal(result.tables.length, 2);
    await assert.rejects(
      tables.commitRows({
        batches: [
          {
            tableId: 'relations',
            operations: [
              {
                operation: 'put',
                key: 'linked',
                ifVersion: null,
                value: { replaced: true },
              },
            ],
          },
        ],
      }),
      { code: 'DATA_ROW_VERSION_CONFLICT' },
    );
    const source = await app.engine.saveSource({
      name: 'Version guard fixture',
      type: 'rss',
      enabled: false,
      url: 'https://example.test/feed',
      code: 'export default async () => [];',
    });
    await app.engine.importItems(source.id, [
      { externalId: 'sample', content: 'first version' },
    ]);
    const item = (await app.store.listItems(source.id, 1, 0))[0];
    await tables.commitRows({
      sourceVersions: [{ id: item.id, contentHash: item.contentHash }],
      batches: [
        {
          tableId: 'relations',
          operations: [
            { operation: 'put', key: 'versioned', value: { valid: true } },
          ],
        },
      ],
    });
    await app.engine.importItems(source.id, [
      { externalId: 'sample', content: 'updated version' },
    ]);
    await assert.rejects(
      tables.commitRows({
        sourceVersions: [{ id: item.id, contentHash: item.contentHash }],
        batches: [
          {
            tableId: 'relations',
            operations: [{ operation: 'delete', key: 'versioned' }],
          },
        ],
      }),
      { code: 'ITEM_VERSION_CONFLICT' },
    );
    assert.ok(await tables.getRow('relations', 'versioned'));
    assert.deepEqual(
      (await tables.getRow('relations', 'linked', ['link']))?.value,
      { link: 'sample' },
    );
    const projected = await tables.rows({
      tableId: 'relations',
      select: ['link'],
      orderBy: { field: 'link', direction: 'asc' },
    });
    assert.deepEqual(projected.items[0].value, { link: 'sample' });
    const tools = createPlatformTools({ tables } as PlatformServices);
    await assert.rejects(
      tools.invoke(
        'table_rows_commit',
        {
          batches: [
            {
              tableId: definition.id,
              operations: [{ operation: 'delete', key: 'sample' }],
            },
            {
              tableId: 'relations',
              operations: [{ operation: 'delete', key: 'linked' }],
            },
          ],
        },
        {
          authInfo: { clientId: 'task:fixture' },
          tableGrants: [{ id: definition.id, access: 'write' }],
        },
      ),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    assert.ok(await tables.getRow(definition.id, 'sample'));
  } finally {
    await app.db.close();
  }
});

test('exact vector recall includes older matches beyond five hundred rows and ignores malformed vectors', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  const space = 'c'.repeat(64);
  try {
    await tables.save({
      id: 'vector-history',
      title: 'History',
      schema: { type: 'object' },
    });
    await db.query(
      `INSERT INTO data_rows(table_id,key,value,updated_at)
      SELECT 'vector-history',n::text,jsonb_build_object('embeddingSpace',$1::text,'embedding',
        CASE WHEN n=1 THEN '[1,0]'::jsonb ELSE '[0,1]'::jsonb END),
        clock_timestamp()-((602-n)*interval '1 minute')
      FROM generate_series(1,601) n`,
      [space],
    );
    await tables.putRow('vector-history', 'bad-values', {
      embeddingSpace: space,
      embedding: ['oops', 1],
    });
    const result = await tables.searchVectors({
      tableId: 'vector-history',
      space,
      vector: [1, 0],
      limit: 3,
    });
    assert.equal(result.items[0].key, '1');
    assert.equal(result.items[0].score, 1);
    assert.equal(result.compared, 601);
    assert.equal(result.truncated, false);
  } finally {
    await db.close();
  }
});

test('table revision guards include deletions and projected subscriptions preserve row provenance', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  const tasks = createTaskStore(db);
  try {
    await tables.save({
      id: 'projected',
      title: 'Projection',
      schema: { type: 'object' },
    });
    const definition = taskDefinitionSchema.parse({
      name: 'Read projected changes',
      enabled: true,
      onTable: { tableId: 'projected', select: ['name'], batchSize: 3 },
      nodes: [
        { id: 'read', name: 'Read', code: 'export default async () => null;' },
      ],
    });
    const task = await tasks.save(randomUUID(), definition);
    assert.ok(task);
    await tables.putRow('projected', 'a', {
      name: 'before',
      embedding: [1, 0],
      largeText: 'text'.repeat(1000),
    });
    const stamp = await tables.dataRevision('projected');
    await tables.putRow('projected', 'b', { name: 'other' });
    await tables.deleteRow('projected', 'b');
    await assert.rejects(
      tables.commitRows({
        tableVersions: [{ tableId: 'projected', revision: stamp.revision }],
        batches: [
          {
            tableId: 'projected',
            operations: [{ operation: 'delete', key: 'a' }],
          },
        ],
      }),
      { code: 'DATA_ROW_VERSION_CONFLICT' },
    );
    assert.ok(await tables.getRow('projected', 'a'));
    const event = await tasks.tableEvent(task);
    assert.ok(event);
    assert.deepEqual(
      event.changes.map((change) => change.value),
      [{ name: 'before' }, { name: 'other' }, { name: 'other' }],
    );
    assert.deepEqual(
      event.changes.map((change) => change.operation),
      ['put', 'put', 'delete'],
    );
    assert.ok(event.changes.every((change) => BigInt(change.sequence) > 0n));
    const row = await tables.getRow('projected', 'a');
    assert.deepEqual((row?.value as { embedding: number[] }).embedding, [1, 0]);
  } finally {
    await db.close();
  }
});

test('cosine ranking is invariant for tiny input and stored vector scales', async () => {
  const { db } = await setup();
  const tables = createTableService(db);
  const space = 'd'.repeat(64);
  try {
    await tables.save({
      id: 'scaled-vectors',
      title: 'Scaled',
      schema: { type: 'object' },
    });
    for (const [key, embedding] of [
      ['normal', [1, 0]],
      ['tiny', [1e-200, 0]],
      ['diagonal', [1e-200, 1e-200]],
      ['mixed', [1, 1e-200]],
    ] as const)
      await tables.putRow('scaled-vectors', key, {
        embeddingSpace: space,
        embedding,
      });
    for (const vector of [
      [1, 0],
      [1e-200, 0],
      [Number.MIN_VALUE, 0],
    ]) {
      const result = await tables.searchVectors({
        tableId: 'scaled-vectors',
        space,
        vector,
      });
      assert.equal(result.compared, 4);
      for (const key of ['normal', 'tiny', 'mixed'])
        assert.ok(
          Math.abs(result.items.find((row) => row.key === key)!.score - 1) <
            1e-6,
        );
      assert.ok(
        Math.abs(
          result.items.find((row) => row.key === 'diagonal')!.score -
            Math.SQRT1_2,
        ) < 1e-6,
      );
    }
    const diagonal = await tables.searchVectors({
      tableId: 'scaled-vectors',
      space,
      vector: [Number.MIN_VALUE, Number.MIN_VALUE],
    });
    assert.ok(
      Math.abs(
        diagonal.items.find((row) => row.key === 'normal')!.score -
          Math.SQRT1_2,
      ) < 1e-6,
    );
  } finally {
    await db.close();
  }
});
