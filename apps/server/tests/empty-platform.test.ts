import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { bootstrap } from '../src/bootstrap.ts';
import { embeddedDatabase } from './helpers.ts';

const businessTables = [
  'auth_sites',
  'auth_drivers',
  'auth_connections',
  'sources',
  'source_repairs',
  'research_tasks',
  'research_runs',
  'research_candidates',
  'item_translations',
  'collected_items',
  'collected_item_exclusions',
  'collection_runs',
  'collection_changes',
  'collection_change_clock',
  'collection_priority_receipts',
  'platform_adapters',
  'topics',
  'topic_tasks',
  'topic_research_tasks',
  'report_endpoints',
  'report_receipts',
  'report_deliveries',
  'storage_retention',
  'source_secrets',
];

async function fixture(t: TestContext, missing: string[]) {
  const root = await mkdtemp(join(tmpdir(), 'ow-empty-platform-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'db');
  const apiToken = randomUUID();
  const db = embeddedDatabase(directory);
  try {
    await db.exec(
      await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
    );
    for (const name of missing)
      await db.exec('ALTER TABLE ' + name + ' RENAME TO detached_' + name);
  } finally {
    await db.close();
  }
  async function boot(applicationPreset: string) {
    const app = await bootstrap(
      {
        host: '127.0.0.1',
        port: 0,
        assetsDir: join(root, 'assets'),
        databaseUrl: directory,
        applicationPreset,
        apiToken,
      },
      embeddedDatabase,
    );
    const client = new Client({ name: 'empty-platform-test', version: '1' });
    const close = async () => {
      try {
        await client.close();
      } finally {
        await app.close();
      }
    };
    try {
      assert.ok(app.address && typeof app.address !== 'string');
      const origin = 'http://127.0.0.1:' + app.address.port;
      const headers = { authorization: 'Bearer ' + apiToken };
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', origin), {
          requestInit: { headers },
        }),
      );
      async function api(
        path: string,
        method = 'GET',
        body?: unknown,
        status = 200,
      ) {
        const response = await fetch(origin + '/api/' + path, {
          method,
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        assert.equal(response.status, status, method + ' ' + path);
        return response.json();
      }
      async function call(name: string, args: Record<string, unknown> = {}) {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, name);
        return result.structuredContent;
      }
      const names = new Set(
        (await client.listTools()).tools.map((tool) => tool.name),
      );
      return { api, call, names, close };
    } catch (error) {
      await close();
      throw error;
    }
  }
  return { directory, boot };
}

test('bare host keeps only core operations and round-trips HTTP/MCP writes with every business table detached', async (t) => {
  const { directory, boot } = await fixture(t, businessTables);
  let task: { taskId: string; revision: number } | undefined;
  for (const preset of ['empty', 'default']) {
    const { api, call, names, close } = await boot(preset);
    try {
      const catalog = await api('applications');
      assert.ok(catalog.items.length > 0);
      for (const item of catalog.items) {
        assert.equal(item.installedVersion, null, item.id);
        assert.notEqual(item.state, 'enabled', item.id);
      }
      for (const path of [
        'sources',
        'auth/sites',
        'research/tasks',
        'topics',
        'report-endpoints',
      ])
        await api(path, 'GET', undefined, 404);
      for (const name of [
        'sources_list',
        'repairs_list',
        'research_tasks_list',
        'auth_sites_list',
        'topics_list',
        'report_endpoints_list',
        'settings_translation_set', 'tasks_save', 'settings_llm_set', 'conversations_list',
      ])
        assert.equal(names.has(name), false, name);
      for (const name of [
        'tables_save',
        'platform_applications_list',
        'settings_get',
      ])
        assert.ok(names.has(name), name);
      await call('platform_overview');
      await call('settings_get');
      await api('tasks','POST',{},404);
      if (!task) {
        const opened=await api('applications','POST',{id:'workflows',revision:catalog.revision,action:'install'});
        const { table } = await api('tables', 'POST', {
          definition: {
            id: 'sales',
            title: 'Sales',
            schema: { type: 'object' },
          },
        });
        assert.equal(table.id, 'sales');
        await call('table_rows_put', {
          tableId: 'sales',
          key: 'a',
          value: { units: 2 },
        });
        task = await api(
          'tasks',
          'POST',
          {
            definition: {
              name: 'Summary',
              nodes: [
                { id: 'total', name: 'Total', code: 'export default ()=>22' },
              ],
            },
          },
          201,
        );
        await api('applications','POST',{id:'workflows',revision:opened.revision,action:'uninstall'});
      }
      assert.ok(task?.taskId);
      assert.equal(
        (await api('tasks/' + task.taskId)).task.revision,
        task.revision,
      );
      const { items } = await api('tables/sales/rows');
      assert.deepEqual(
        items.map((row: { value: unknown }) => row.value),
        [{ units: 2 }],
      );
      if (preset === 'default') {
        await api('tables/sales/rows', 'PUT', {
          key: 'b',
          value: { units: 4 },
        });
        const summary = await call('table_rows_aggregate', {
          tableId: 'sales',
          fields: ['units'],
        });
        assert.ok(summary && typeof summary === 'object' && 'items' in summary);
        assert.deepEqual(summary.items, [
          {
            group: null,
            count: 2,
            fields: { units: { count: 2, sum: 6, min: 2, max: 4, avg: 3 } },
          },
        ]);
        await call('tasks_delete', {
          taskId: task.taskId,
          revision: task.revision,
        });
        assert.equal((await api('tasks')).items.length, 0);
      }
    } finally {
      await close();
    }
    const db = embeddedDatabase(directory);
    try {
      assert.deepEqual(
        (await db.query('SELECT id FROM application_packages')).rows.map(r=>r.id),
        ['workflows'],
      );
      const choices = (
        await db.query('SELECT applications FROM application_installation')
      ).rows[0].applications;
      assert.ok(
        Object.values(choices as Record<string, string>).every(
          (state) => state === 'absent',
        ),
      );
    } finally {
      await db.close();
    }
  }
});

test('missing collection storage blocks only its dependants and restoring it keeps independent changes', async (t) => {
  const { directory, boot } = await fixture(t, ['collection_runs']);
  for (const missing of [true, false]) {
    const { api, call, names, close } = await boot('default');
    try {
      const catalog = await api('applications');
      const state = (id: string) =>
        catalog.items.find((item: { id: string }) => item.id === id)?.state;
      for (const id of [
        'collection',
        'repair',
        'report',
        'translation',
        'research',
      ])
        assert.equal(state(id), missing ? 'unavailable' : 'enabled', id);
      for (const id of ['topics', 'accounts'])
        assert.equal(state(id), 'enabled', id);
      assert.equal(names.has('sources_list'), !missing);
      assert.equal(names.has('repairs_list'), !missing);
      await api('sources', 'GET', undefined, missing ? 404 : 200);
      await api('topics');
      await call('topics_list');
      await api('auth/sites');
      await call('auth_sites_list');
      if (missing)
        await call('tables_save', {
          definition: {
            id: 'independent',
            title: 'Independent',
            schema: { type: 'object' },
          },
        });
      assert.equal(
        (await api('tables/independent')).table.title,
        'Independent',
      );
    } finally {
      await close();
    }
    if (missing) {
      const db = embeddedDatabase(directory);
      try {
        await db.exec(
          'ALTER TABLE detached_collection_runs RENAME TO collection_runs',
        );
      } finally {
        await db.close();
      }
    }
  }
});
