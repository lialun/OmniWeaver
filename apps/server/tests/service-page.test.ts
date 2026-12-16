import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import { publishedService } from '../src/tasks/services.ts';
import {
  readServicePage,
  servicePage,
  servicePageQuery,
} from '../src/tasks/service-page.ts';
import { createTableService } from '../src/tables/service.ts';
import { setup } from './helpers.ts';

const name = 'biz_stock',
  tableId = 'products';
const view = {
  id: 'stock',
  tableId,
  fields: ['title', 'units', 'release'],
  where: { release: 'published' },
  orderBy: { field: 'units', direction: 'desc' },
};
const html = `<button data-topic-service="biz_stock">Adjust</button>
<section data-topic-view="stock"><input data-topic-search>
<select data-topic-filter="title"></select>
<select data-topic-sort><option value="">Default</option><option value="units:asc">Low first</option></select>
<template><span data-field="title"></span><span data-field="units"></span></template></section>`;
const page = { html, css: '', views: [view] };
const definition = {
  name: 'Inventory',
  service: {
    name,
    target: 'workspace',
    description: 'Stock count',
    outputNode: 'entry',
    page,
  },
  inputSchema: { type: 'object' },
  nodes: [
    {
      id: 'entry',
      name: 'Stock',
      code: 'export default async()=>{throw Error("must not execute")}',
      tools: ['table_rows_list'],
      tables: [{ id: tableId, access: 'read' }],
      outputSchema: { type: 'object' },
    },
  ],
};
const publish = (input: unknown = definition) =>
  publishedService(randomUUID(), 1, taskDefinitionSchema.parse(input));

test('workspace page validates table grants on one node and restricts markup to declared bindings', () => {
  const invalid = { code: 'TASK_SERVICE_INVALID' };
  const node = definition.nodes[0];
  for (const access of ['read', 'write', 'manage'])
    assert.ok(
      publish({
        ...definition,
        nodes: [{ ...node, tables: [{ id: tableId, access }] }],
      }).page,
    );
  for (const nodes of [
    [{ ...node, tables: [] }],
    [{ ...node, tools: [] }],
    [{ ...node, tables: [{ id: 'other', access: 'read' }] }],
    [
      { ...node, tools: [] },
      { ...node, id: 'second', tables: [] },
    ],
  ])
    assert.throws(() => publish({ ...definition, nodes }), invalid);
  assert.throws(
    () =>
      publish({
        ...definition,
        service: { ...definition.service, target: 'source' },
      }),
    invalid,
  );
  for (const markup of [
    '<button data-workspace-open="tasks"></button>' + html,
    '<div data-workspace-list="sources"></div>' + html,
    html.replace('biz_stock', 'biz_other'),
    html.replace('data-topic-view="stock"', 'data-topic-view="undefined"'),
    html.replace('data-field="title"', 'data-field="hidden"'),
    html.replace('data-topic-filter="title"', 'data-topic-filter="release"'),
    html.replace('units:asc', 'hidden:desc'),
    html.replace('<span data-field="title">', '<span data-workspace-item>'),
  ])
    assert.throws(
      () =>
        publish({
          ...definition,
          service: { ...definition.service, page: { ...page, html: markup } },
        }),
      invalid,
    );
  for (const views of [
    [view, view],
    [{ ...view, fields: [] }],
    [{ ...view, fields: ['units', 'units'] }],
    [{ ...view, orderBy: { field: 'hidden' } }],
    [{ ...view, fields: ['constructor'] }],
  ])
    assert.equal(servicePage.safeParse({ ...page, views }).success, false);
});

test('released page scopes filtering, search, ordering and pagination to disclosed fields and never invokes code', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const tables = createTableService(db);
  await tables.save({
    id: tableId,
    title: 'Products',
    schema: { type: 'object' },
  });
  await tables.applyRows(tableId, [
    {
      key: 'one',
      operation: 'put',
      value: {
        title: 'Public 1',
        units: 0,
        release: 'published',
        hidden: 'needle',
      },
    },
    {
      key: 'two',
      operation: 'put',
      value: {
        title: 'Public 2',
        units: 9,
        release: 'published',
        hidden: 'needle',
      },
    },
    {
      key: 'three',
      operation: 'put',
      value: { title: 'Hidden', units: 20, release: 'draft' },
    },
  ]);
  const item = publish();
  const q = { name, release: item.release, viewId: view.id, limit: 1 };
  const read = (patch: Record<string, unknown>) =>
    readServicePage(tables, item, { ...q, ...patch });
  const first = {
    value: { title: 'Public 2', units: 9, release: 'published' },
  };
  const second = {
    value: { title: 'Public 1', units: 0, release: 'published' },
  };
  assert.deepEqual(await read({ query: 'PUBLIC' }), {
    items: [first],
    nextOffset: 1,
  });
  assert.deepEqual(await read({ offset: 1 }), {
    items: [second],
    nextOffset: null,
  });
  assert.deepEqual(await read({ where: { units: 0 } }), {
    items: [second],
    nextOffset: null,
  });
  assert.deepEqual(
    await read({ orderBy: { field: 'units', direction: 'asc' } }),
    { items: [second], nextOffset: 1 },
  );
  for (const query of ['needle', 'hidden', 'one', 'draft'])
    assert.deepEqual(await read({ query }), { items: [], nextOffset: null });
  for (const patch of [
    { where: { hidden: 'needle' } },
    { where: { release: 'draft' } },
    { where: { release: 'published' } },
    { orderBy: { field: 'hidden' } },
    { viewId: 'other' },
  ])
    await assert.rejects(read(patch), { code: 'INVALID_ARGUMENT' });
  for (const patch of [
    { tableId: 'other' },
    { select: ['hidden'] },
    { orderBy: { field: 'title', scope: 'row' } },
    { limit: 101 },
  ])
    assert.equal(servicePageQuery.safeParse({ ...q, ...patch }).success, false);
  await assert.rejects(read({ release: 'stale' }), {
    code: 'TASK_REVISION_CONFLICT',
  });
  await assert.rejects(read({ name: 'biz_other' }), {
    code: 'TASK_SERVICE_NOT_FOUND',
  });
  await assert.rejects(readServicePage(tables, { ...item, paused: true }, q), {
    code: 'TASK_SERVICE_NOT_FOUND',
  });
});
