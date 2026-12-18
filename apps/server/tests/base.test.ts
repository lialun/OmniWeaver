import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Database, SqlSession } from '../src/persistence/database.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createSettingsStore } from '../src/persistence/settings.ts';
import { createVault } from '../src/persistence/vault.ts';
import { createEventBus } from '../src/events/bus.ts';
import { createDbService } from '../src/db/service.ts';
import { createModuleService } from '../src/modules/service.ts';
import { createBaseMcpServer } from '../src/mcp/server.ts';

async function openTestDb(): Promise<Database> {
  const pg = new PGlite();
  const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  await pg.exec(schema);
  const query = async (sql: string, params?: unknown[]) => {
    const res = await pg.query(sql, params);
    return { rows: res.rows as Record<string, unknown>[] };
  };
  const exec = async (sql: string) => {
    await pg.exec(sql);
  };
  return {
    query,
    exec,
    transaction: async (fn) => {
      const session: SqlSession = { query, exec };
      await pg.exec('BEGIN');
      try {
        const result = await fn(session);
        await pg.exec('COMMIT');
        return result;
      } catch (error) {
        await pg.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => pg.close(),
  };
}

test('minimal base: in-process ESM hot-reload, Module Actions, prefix secrets, native PG governance and IDE-MCP', async () => {
  const db = await openTestDb();
  const eventBus = createEventBus();
  const secretOpts = { apiToken: 'test-token-only' };
  const box = createSecretBox(secretOpts);
  const settings = createSettingsStore(db, secretOpts);
  const vault = createVault(db, box);
  const dbService = createDbService(db, eventBus);
  const modules = createModuleService({
    db,
    dbService,
    eventBus,
    vault,
    settings,
    defaultProxyUrl: 'http://127.0.0.1:7890',
  });
  const mcpServer = createBaseMcpServer({ modules, dbService, eventBus, vault });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'base-test', version: '1.0.0' });

  async function call<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, undefined, `MCP tool ${name} failed: ${JSON.stringify(res)}`);
    return res.structuredContent as T;
  }

  try {
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // 1. Read DB modeling guide & module schema
    const guide = await call<{ schema: string; principles: string[] }>('db_guide');
    assert.equal(guide.schema, 'app_data');
    assert.ok(guide.principles.length >= 5);

    const schema = await call<{ sdkModule: string; sdkDeclarations: string }>('module_schema');
    assert.equal(schema.sdkModule, '@omniweaver/sdk');
    assert.ok(schema.sdkDeclarations.includes('actions:'));

    // 2. Host rejects single-jsonb dump anti-pattern
    const badJsonb = await client.callTool({
      name: 'db_table_create',
      arguments: {
        table: 'bad_dump',
        comment: '反模式测试表',
        columns: [
          { name: 'id', type: 'text', primaryKey: true, comment: '主键' },
          { name: 'data', type: 'jsonb', comment: '全部塞这里' },
        ],
      },
    });
    assert.equal(badJsonb.isError, true);

    // 3. Create governed native PG table with comments, PK, audit columns & index
    const created = await call<{ created: boolean; table: string; columns: string[]; indexes: string[] }>(
      'db_table_create',
      {
        table: 'stock_quotes',
        comment: '股票实时行情快照表，覆盖A股/港股/美股',
        columns: [
          { name: 'symbol', type: 'text', primaryKey: true, comment: '标准证券代码，如 sh600519' },
          { name: 'market', type: 'text', comment: '市场标识：CN/HK/US' },
          { name: 'price', type: 'numeric(14,4)', comment: '最新成交价（原币种）' },
        ],
        indexes: [{ columns: ['market', 'updated_at'], unique: false, method: 'btree' }],
      },
    );
    assert.equal(created.created, true);
    assert.ok(created.columns.includes('created_at'));
    assert.ok(created.columns.includes('updated_at'));

    // 4. Security boundary: db_query cannot touch public.platform_secrets
    const forbidden = await client.callTool({
      name: 'db_query',
      arguments: { sql: 'SELECT * FROM public.platform_secrets' },
    });
    assert.equal(forbidden.isError, true);

    // 5a. Skill gate blocks module_create before reading platform/engineering-principles
    const blockedBeforeSkill = await client.callTool({
      name: 'module_create',
      arguments: {
        enabled: true,
        files: {
          'manifest.json': JSON.stringify({ id: 'gate_test', name: 'Gate Test', entry: 'index.ts' }),
          'index.ts': 'export default async function() { return { ok: true }; }\n',
        },
      },
    });
    assert.equal(blockedBeforeSkill.isError, true);
    assert.equal((blockedBeforeSkill.structuredContent as { code?: string }).code, 'SKILL_REQUIRED');

    await call('skills_read', { moduleId: 'platform', skillId: 'engineering-principles' });

    // 5b. Reject action parameter missing description
    const badAction = await client.callTool({
      name: 'module_create',
      arguments: {
        enabled: true,
        files: {
          'manifest.json': JSON.stringify({
            id: 'bad_action_mod',
            name: 'Bad Action',
            entry: 'index.ts',
            actions: [
              {
                name: 'ping',
                title: 'Ping',
                description: 'Ping test',
                inputSchema: {
                  type: 'object',
                  properties: { msg: { type: 'string' } },
                  required: ['msg'],
                },
              },
            ],
          }),
          'index.ts': 'export async function ping() { return { ok: true }; }\n',
        },
      },
    });
    assert.equal(badAction.isError, true);

    // 6. Create reusable library + provider module with internal & public actions + prefix secrets
    await call('module_create', {
      enabled: true,
      files: {
        'manifest.json': JSON.stringify({
          id: 'quote_lib',
          name: 'Quote Helper',
          entry: 'index.ts',
          library: true,
        }),
        'index.ts': `export function roundPrice(v: number) { return Math.round(v * 100) / 100; }\n`,
      },
    });

    await call('module_create', {
      enabled: true,
      files: {
        'manifest.json': JSON.stringify({
          id: 'stock_app',
          name: 'Stock Collector',
          entry: 'index.ts',
          permissions: { db: 'write', events: true, secrets: ['demo_*'] },
          actions: [
            {
              name: 'save_quote',
              title: 'Save Stock Quote',
              description: 'Upsert a stock quote into stock_quotes.',
              public: true,
              uiHint: 'card',
              inputSchema: {
                type: 'object',
                properties: {
                  symbol: { type: 'string', description: 'Ticker symbol, e.g. sh600519' },
                  market: { type: 'string', description: 'Market code: CN, HK, or US' },
                  price: { type: 'number', description: 'Latest price in local currency' },
                },
                required: ['symbol', 'market', 'price'],
              },
            },
            {
              name: 'internal_secret_check',
              title: 'Internal Secret Check',
              description: 'Internal-only action verifying prefix secret read/write.',
              public: false,
              inputSchema: {
                type: 'object',
                properties: {
                  key: { type: 'string', description: 'Secret key under demo_* prefix' },
                  value: { type: 'string', description: 'Secret value to store' },
                },
                required: ['key', 'value'],
              },
            },
          ],
          views: [{ id: 'dashboard', slot: 'sidebar', title: '股票看板', entry: 'ui/index.html' }],
        }),
        'index.ts': `import type { ModuleContext } from '@omniweaver/sdk';
import { roundPrice } from '@omniweaver/modules/quote_lib';

export async function save_quote(ctx: ModuleContext, input: { symbol: string; market: string; price: number }) {
  const price = roundPrice(input.price);
  await ctx.db.exec(
    'INSERT INTO stock_quotes(symbol, market, price, updated_at) VALUES($1, $2, $3, clock_timestamp()) ON CONFLICT(symbol) DO UPDATE SET price=EXCLUDED.price, updated_at=clock_timestamp()',
    [input.symbol, input.market, price],
  );
  await ctx.events.publish('stock:updated', { symbol: input.symbol, price });
  const res = await ctx.db.query('SELECT symbol, market, price FROM stock_quotes WHERE symbol=$1', [input.symbol]);
  return { saved: res.rows[0] ?? null, proxyUrl: ctx.proxyUrl };
}

export async function internal_secret_check(ctx: ModuleContext, input: { key: string; value: string }) {
  await ctx.secrets.set(input.key, input.value);
  const readBack = await ctx.secrets.get(input.key);
  return { matched: readBack === input.value };
}

export default async function run(ctx: ModuleContext) {
  return ctx.actions.call('stock_app.save_quote', { symbol: 'sh600519', market: 'CN', price: 1508.456 });
}
`,
        'ui/index.html': '<!doctype html><html><body><h1>Native PG Stock Dashboard</h1></body></html>',
      },
    });

    // 7. In-process ESM execution + cross-action call
    const ran = await call<{ ok: boolean; output: { saved: { symbol: string; price: string }; proxyUrl: string } }>('module_run', {
      moduleId: 'stock_app',
    });
    assert.equal(ran.ok, true);
    assert.equal(ran.output.saved.symbol, 'sh600519');
    assert.equal(Number(ran.output.saved.price), 1508.46);
    assert.equal(ran.output.proxyUrl, 'http://127.0.0.1:7890');

    // 8. Action discovery & visibility control (public:false vs public:true + runtime override)
    const publicActions = await call<{ items: Array<{ actionId: string; public: boolean }> }>('module_actions_list', {
      publicOnly: true,
    });
    assert.deepEqual(publicActions.items.map((a) => a.actionId), ['stock_app.save_quote']);

    await modules.setActionVisibility('stock_app.save_quote', false);
    await assert.rejects(
      () => modules.callAction('stock_app.save_quote', { symbol: 'usNVDA', market: 'US', price: 130 }, { requirePublic: true }),
      { code: 'ACTION_NOT_PUBLIC' },
    );
    await modules.setActionVisibility('stock_app.save_quote', null);

    // 9. Prefix-wildcard secret permission works for demo_key and blocks other_key
    const secOk = await call<{ ok: boolean; output: { matched: boolean } }>('module_action_call', {
      actionId: 'stock_app.internal_secret_check',
      input: { key: 'demo_token', value: 'super-secret-123' },
    });
    assert.equal(secOk.output.matched, true);

    const secDenied = await client.callTool({
      name: 'module_action_call',
      arguments: {
        actionId: 'stock_app.internal_secret_check',
        input: { key: 'other_token', value: 'blocked' },
      },
    });
    assert.equal(secDenied.isError, true);

    // 10. db_explain + event bus verification
    const explained = await call<{ plan: unknown[] }>('db_explain', {
      sql: 'SELECT symbol, price FROM stock_quotes WHERE market=$1',
      params: ['CN'],
    });
    assert.ok(Array.isArray(explained.plan) && explained.plan.length > 0);

    const recent = await call<{ items: Array<{ topic: string }> }>('events_recent', {});
    assert.ok(recent.items.some((e) => e.topic === 'db:stock_quotes'));
    assert.ok(recent.items.some((e) => e.topic === 'stock:updated'));
  } finally {
    modules.close();
    await client.close();
    await mcpServer.close();
    await db.close();
  }
});
