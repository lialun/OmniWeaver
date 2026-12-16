import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTableService } from '../src/tables/service.ts';
import { setup } from './helpers.ts';

const tableId = 'orders';
const definition = { id: tableId, title: 'Orders', schema: { type: 'object' } };
const noNumbers = { count: 0, sum: null, avg: null, min: null, max: null };

test('aggregate reads a full filtered dataset in one statement and pages only the groups', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const tables = createTableService(db);
  await tables.save(definition);
  // A typical task can read at most 64 x 100 rows without raising its call budget.
  await db.query(
    `INSERT INTO data_rows(table_id,key,value)
    SELECT $1,i::text,jsonb_build_object('shop',i%4,'sales',i,'paid',i<=10000)
    FROM generate_series(1,10001) i`,
    [tableId],
  );
  const read = db.query.bind(db);
  let calls = 0;
  db.query = async (sql, params) => {
    calls++;
    return read(sql, params);
  };
  const query = { tableId, where: { paid: true }, fields: ['sales'] };
  const all = await tables.aggregate(query);
  assert.equal(calls, 1);
  assert.deepEqual(all, {
    total: 10000,
    totalGroups: 1,
    nextOffset: null,
    items: [
      {
        group: null,
        count: 10000,
        fields: {
          sales: {
            count: 10000,
            sum: 50005000,
            avg: 5000.5,
            min: 1,
            max: 10000,
          },
        },
      },
    ],
  });
  const grouped = { ...query, groupBy: 'shop', limit: 2 };
  const start = await tables.aggregate(grouped);
  assert.equal(start.total, 10000);
  assert.equal(start.totalGroups, 4);
  assert.equal(start.nextOffset, 2);
  assert.deepEqual(
    start.items.map((x) => x.group),
    [0, 1],
  );
  assert.deepEqual(start.items[0], {
    group: 0,
    count: 2500,
    fields: {
      sales: { count: 2500, sum: 12505000, avg: 5002, min: 4, max: 10000 },
    },
  });
  const end = await tables.aggregate({ ...grouped, offset: start.nextOffset });
  assert.deepEqual(
    end.items.map((x) => x.group),
    [2, 3],
  );
  assert.equal(end.nextOffset, null);
  assert.deepEqual(await tables.aggregate({ ...grouped, offset: 100 }), {
    total: 10000,
    totalGroups: 4,
    items: [],
    nextOffset: null,
  });
  assert.equal(calls, 4);
});

test('aggregate separates zero, missing and nonnumeric facts and preserves JSON group types', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const tables = createTableService(db);
  const groupBy = "region' || value->>'foo";
  const field = '销售额 "税后"';
  const query = { tableId, groupBy, fields: [field, 'absent'] };
  await assert.rejects(tables.aggregate(query), { code: 'TABLE_NOT_FOUND' });
  await tables.save(definition);
  assert.deepEqual(await tables.aggregate(query), {
    total: 0,
    totalGroups: 0,
    items: [],
    nextOffset: null,
  });
  assert.deepEqual(await tables.aggregate({ tableId, fields: [field] }), {
    total: 0,
    totalGroups: 1,
    nextOffset: null,
    items: [{ group: null, count: 0, fields: { [field]: noNumbers } }],
  });
  const values = [
    { [field]: null },
    { [groupBy]: null, [field]: '12' },
    { [groupBy]: '1', [field]: 0 },
    { [groupBy]: 1, [field]: -0.1 },
    { [groupBy]: 1, [field]: 0.3 },
    { [groupBy]: 1, [field]: false },
    { [groupBy]: 1, [field]: { amount: 20 } },
  ];
  await tables.applyRows(
    tableId,
    values.map((value, index) => ({
      operation: 'put',
      key: String(index),
      value,
    })),
  );
  const result = await tables.aggregate(query);
  assert.equal(result.total, 7);
  assert.equal(result.totalGroups, 3);
  assert.deepEqual(
    result.items.find((x) => x.group === null),
    {
      group: null,
      count: 2,
      fields: { [field]: noNumbers, absent: noNumbers },
    },
  );
  assert.deepEqual(result.items.find((x) => x.group === '1')?.fields[field], {
    count: 1,
    sum: 0,
    avg: 0,
    min: 0,
    max: 0,
  });
  assert.deepEqual(
    result.items.find((x) => x.group === 1),
    {
      group: 1,
      count: 4,
      fields: {
        [field]: { count: 2, sum: 0.2, avg: 0.1, min: -0.1, max: 0.3 },
        absent: noNumbers,
      },
    },
  );
  assert.deepEqual((await tables.aggregate({ tableId })).items, [
    { group: null, count: 7, fields: {} },
  ]);
  for (const input of [
    { fields: Array(9).fill('x') },
    { groupBy: '' },
    { limit: 101 },
    { offset: -1 },
    { sql: 'x' },
  ])
    await assert.rejects(tables.aggregate({ tableId, ...input }));
});
