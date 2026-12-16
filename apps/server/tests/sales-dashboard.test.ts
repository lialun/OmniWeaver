import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { readServicePage } from '../src/tasks/service-page.ts';
import { setup } from './helpers.ts';
import { openApplications } from '../src/applications/catalog.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
  type OmniToolRegistry,
} from '../src/ai/tools/index.ts';

async function fixture(t: TestContext) {
  const bundle = JSON.parse(
    await readFile(
      new URL('../../../examples/sales-dashboard.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db, 'empty');
  assert.ok(applications.list().items.every((item) => item.state === 'absent'));
  const tables = createTableService(db);
  const llm = {
    async chat(): Promise<never> {
      throw Error('No model expected');
    },
  };
  let tools: OmniToolRegistry;
  const tasks = createTaskService({
    store: createTaskStore(db),
    execute: fixtureExecute,
    collectionEnabled: () => false,
    accountsEnabled: () => false,
    settingsStore,
    settings: createLlmSettings(settingsStore, llm),
    llm,
    tools: () => tools,
  });
  t.after(() => tasks.close());
  tools = createPlatformTools({
    applications,
    tables,
    tasks,
    settings: settingsStore,
  } as PlatformServices);
  return { bundle, tasks, tables };
}

test('sales dashboard installs on an empty platform, accepts unique tickets and aggregates all rows by store', async (t) => {
  const { bundle, tasks, tables } = await fixture(t);
  const { review } = await tasks.reviewBundle({ package: bundle });
  assert.deepEqual(await tables.list(), []);
  const installed = await tasks.installBundle({ package: bundle, review });
  assert.equal(installed.paused, true);
  assert.equal(tasks.publications().length, 0);
  await tasks.changeBundle({
    key: bundle.key,
    release: installed.release,
    action: 'resume',
  });
  const sale = 'biz_record_sale',
    summary = 'biz_sales_by_store';
  const page = tasks.publications().find((s) => s.name === sale)!;
  assert.equal(installed.version, '1.1.0');
  assert.equal(page.version, installed.version);
  const aggregate = tasks.publications().find((s) => s.name === summary)!;
  assert.equal(aggregate.target, 'workspace');
  assert.equal(aggregate.version, installed.version);
  assert.deepEqual(page.page?.actions, [summary]);
  for (const name of [sale, summary])
    assert.ok(page.page?.html.includes('data-topic-service="' + name + '"'));
  assert.equal(page.target, 'workspace');
  assert.ok(page.hasPage);
  assert.equal((await tables.get('shop_sales')).publisherTaskId, page.taskId);
  async function call(name: string, input: unknown) {
    const { release } = tasks.publications().find((s) => s.name === name)!;
    return tasks.callService(name, {
      release,
      input,
      requestId: randomUUID(),
      waitMs: 10000,
    });
  }
  async function run(name: string, input: unknown) {
    const result = await call(name, input);
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    return result.output;
  }
  assert.deepEqual(await run(summary, {}), {
    tickets: 0,
    storeCount: 0,
    stores: [],
    nextPage: null,
  });
  const entries = [
    { ticket: 'E01', store: '东店', units: 12 },
    { ticket: 'W01', store: '西店', units: 7 },
    { ticket: 'E02', store: '东店', units: 3 },
    { ticket: 'N01', store: '北店', units: 0 },
  ];
  for (const item of entries) {
    const saved = (await run(sale, item)) as Record<string, unknown>;
    assert.equal(saved.ticket, item.ticket);
    assert.equal(saved.units, item.units);
  }
  assert.equal(
    (await call(sale, { ...entries[0], units: 100 })).status,
    'failed',
  );
  await assert.rejects(
    call(sale, { ...entries[0], ticket: 'negative', units: -1 }),
    { code: 'TASK_INPUT_INVALID' },
  );
  const result = (await run(summary, {})) as {
    tickets: number;
    storeCount: number;
    stores: Array<{ store: string; tickets: number; units: number }>;
    nextPage: number | null;
  };
  assert.equal(result.tickets, 4);
  assert.equal(result.storeCount, 3);
  assert.equal(result.nextPage, null);
  assert.deepEqual(
    Object.fromEntries(
      result.stores.map((row) => [row.store, [row.tickets, row.units]]),
    ),
    { 东店: [2, 15], 西店: [1, 7], 北店: [1, 0] },
  );
  const rows = await readServicePage(tables, page, {
    name: sale,
    release: page.release,
    viewId: 'sales',
    query: '东店',
  });
  assert.equal(rows.items.length, 2);
  assert.deepEqual(
    rows.items.map((row) => (row.value as { ticket: string }).ticket).sort(),
    ['E01', 'E02'],
  );
  for (let i = 1; i <= 18; i++)
    await run(sale, { ticket: 'S' + i, store: '分店' + i, units: 1 });
  const first = (await run(summary, {})) as typeof result;
  assert.equal(first.storeCount, 21);
  assert.equal(first.tickets, 22);
  assert.equal(first.stores.length, 20);
  assert.equal(first.nextPage, 2);
  const second = (await run(summary, {
    page: first.nextPage,
  })) as typeof result;
  assert.equal(second.nextPage, null);
  const all = [...first.stores, ...second.stores];
  assert.equal(new Set(all.map((row) => row.store)).size, 21);
  assert.equal(
    all.reduce((total, row) => total + row.units, 0),
    40,
  );

  const active = (await tasks.listBundles({ key: bundle.key })).items[0];
  await tasks.changeBundle({
    key: bundle.key,
    release: active.release,
    action: 'withdraw',
  });
  assert.equal(tasks.publications().length, 0);
  assert.equal(
    (await tables.rows({ tableId: 'shop_sales', limit: 30 })).items.length,
    22,
  );
});

test('upgrading the one-button dashboard preserves the publisher and previous sales', async (t) => {
  const { bundle, tasks, tables } = await fixture(t);
  const prior = structuredClone(bundle);
  prior.version = '1.0.0';
  for (const member of prior.workflows) member.service.version = prior.version;
  const page = prior.workflows[0].service.page;
  delete page.actions;
  page.html = page.html.replace(
    '<button data-topic-service="biz_sales_by_store">按门店汇总</button>',
    '',
  );
  const { review } = await tasks.reviewBundle({ package: prior });
  const installed = await tasks.installBundle({ package: prior, review });
  const key = prior.key;
  await tasks.changeBundle({
    key,
    release: installed.release,
    action: 'resume',
  });
  const old = tasks
    .publications()
    .find((item) => item.name === 'biz_record_sale')!;
  const receipt = await tasks.callService(old.name, {
    release: old.release,
    input: { ticket: 'OLD1', store: '原门店', units: 6 },
    requestId: randomUUID(),
    waitMs: 10000,
  });
  assert.equal(receipt.status, 'succeeded');
  const active = (await tasks.listBundles({ key })).items[0];
  await tasks.changeBundle({ key, release: active.release, action: 'pause' });
  const next = await tasks.reviewBundle({ package: bundle });
  const upgraded = await tasks.installBundle({
    package: bundle,
    review: next.review,
    expectedRelease: next.update!.expectedRelease,
  });
  assert.equal(upgraded.paused, true);
  await tasks.changeBundle({
    key,
    release: upgraded.release,
    action: 'resume',
  });
  const current = tasks.publications().find((item) => item.name === old.name)!;
  assert.equal(current.taskId, old.taskId);
  assert.notEqual(current.release, old.release);
  assert.deepEqual(current.page?.actions, ['biz_sales_by_store']);
  const rows = await readServicePage(tables, current, {
    name: current.name,
    release: current.release,
    viewId: 'sales',
    query: 'OLD1',
  });
  assert.equal(rows.items.length, 1);
  assert.equal((rows.items[0].value as { units: number }).units, 6);
});
