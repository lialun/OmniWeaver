import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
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
  const server = createApiServer(
    app.engine,
    token,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { tables } as ApiDependencies,
  );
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
