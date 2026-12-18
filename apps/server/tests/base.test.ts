import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import type { Database, SqlSession } from '../src/persistence/database.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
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

test('minimal base: governed native PG app_data tables, indexes, explain, in-memory bus, modules and IDE-MCP', async () => {
  const db = await openTestDb();
  const eventBus = createEventBus();
  const box = createSecretBox({ apiToken: 'test-token-only' });
  const vault = createVault(db, box);
  const dbService = createDbService(db, eventBus);
  const modules = createModuleService({
    db,
    dbService,
    eventBus,
    getSecret: (key) => vault.getPlaintext(key),
    executeCode: fixtureExecute,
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
    assert.ok(schema.sdkDeclarations.includes('db:'));

    // 2. Host rejects single-jsonb dump anti-pattern and missing comments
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

    // 3. Create governed native PG table with comments, primary key, auto audit columns & initial index
    const created = await call<{ created: boolean; table: string; columns: string[]; indexes: string[] }>(
      'db_table_create',
      {
        table: 'stock_quotes',
        comment: '股票实时行情快照表，覆盖A股/港股/美股',
        columns: [
          { name: 'symbol', type: 'text', primaryKey: true, comment: '标准证券代码，如 sh600519、usAAPL' },
          { name: 'market', type: 'text', comment: '市场标识：CN/HK/US' },
          { name: 'price', type: 'numeric(14,4)', comment: '最新成交价（原币种）' },
          { name: 'change_percent', type: 'numeric(8,4)', default: '0', comment: '涨跌幅百分比' },
        ],
        indexes: [{ columns: ['market', 'updated_at'], unique: false, method: 'btree' }],
      },
    );
    assert.equal(created.created, true);
    assert.ok(created.columns.includes('created_at'));
    assert.ok(created.columns.includes('updated_at'));
    assert.deepEqual(created.indexes, ['idx_stock_quotes_market_updated_at']);

    // 4. Safely evolve table with db_table_alter & add index with db_index_create
    await call('db_table_alter', {
      table: 'stock_quotes',
      addColumns: [
        { name: 'quote_time', type: 'text', nullable: true, comment: '上游行情时间戳' },
      ],
    });
    const idx = await call<{ created: boolean; index: string }>('db_index_create', {
      table: 'stock_quotes',
      columns: ['market', 'price'],
    });
    assert.equal(idx.index, 'idx_stock_quotes_market_price');

    const listedTables = await call<{ items: Array<{ table: string; comment: string; columns: unknown[]; indexes: unknown[] }> }>('db_tables');
    assert.equal(listedTables.items.length, 1);
    assert.equal(listedTables.items[0].table, 'stock_quotes');
    assert.ok(listedTables.items[0].comment.includes('股票实时行情'));

    // 5. Security boundary: db_query cannot touch public.platform_secrets
    const forbidden = await client.callTool({
      name: 'db_query',
      arguments: { sql: 'SELECT * FROM public.platform_secrets' },
    });
    assert.equal(forbidden.isError, true);

    // 6. Create reusable library + upper-layer module using native ctx.db.exec / ctx.db.query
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
          permissions: { db: 'write', events: true },
          views: [{ id: 'dashboard', slot: 'sidebar', title: '股票看板', entry: 'ui/index.html' }],
        }),
        'index.ts': `import type { ModuleContext } from '@omniweaver/sdk';
import { roundPrice } from '@omniweaver/modules/quote_lib';
export default async function run(ctx: ModuleContext) {
  const input = (ctx.input ?? { symbol: 'sh600519', market: 'CN', price: 1508.456 }) as { symbol: string; market: string; price: number };
  const price = roundPrice(input.price);
  await ctx.db.exec(
    'INSERT INTO stock_quotes(symbol, market, price, updated_at) VALUES($1, $2, $3, clock_timestamp()) ON CONFLICT(symbol) DO UPDATE SET price=EXCLUDED.price, updated_at=clock_timestamp()',
    [input.symbol, input.market, price],
  );
  await ctx.events.publish('stock:updated', { symbol: input.symbol, price });
  const res = await ctx.db.query('SELECT symbol, market, price FROM stock_quotes WHERE symbol=$1', [input.symbol]);
  return { saved: res.rows[0] ?? null };
}
`,
        'ui/index.html': '<!doctype html><html><body><h1>Native PG Stock Dashboard</h1></body></html>',
      },
    });

    const ran = await call<{ ok: boolean; output: { saved: { symbol: string; price: string } } }>('module_run', {
      moduleId: 'stock_app',
      input: { symbol: 'sh600519', market: 'CN', price: 1508.456 },
    });
    assert.equal(ran.ok, true);
    assert.equal(ran.output.saved.symbol, 'sh600519');
    assert.equal(Number(ran.output.saved.price), 1508.46);

    // 7. db_explain analyzes execution plan cleanly
    const explained = await call<{ plan: unknown[]; recommendations: string[] }>('db_explain', {
      sql: 'SELECT symbol, price FROM stock_quotes WHERE market=$1 ORDER BY price DESC',
      params: ['CN'],
    });
    assert.ok(Array.isArray(explained.plan) && explained.plan.length > 0);

    // 8. In-memory event bus fired both db:stock_quotes and stock:updated
    const recent = await call<{ items: Array<{ topic: string }> }>('events_recent', {});
    assert.ok(recent.items.some((e) => e.topic === 'db:stock_quotes'));
    assert.ok(recent.items.some((e) => e.topic === 'stock:updated'));

    // 9. Vault encryption check
    await call('secrets_set', { key: 'api_demo', value: 'top-secret' });
    assert.equal(await vault.getPlaintext('api_demo'), 'top-secret');
  } finally {
    modules.close();
    await client.close();
    await mcpServer.close();
    await db.close();
  }
});
