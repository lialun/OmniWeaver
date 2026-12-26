import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Database, SqlSession } from '../src/persistence/database.ts';
import { runMigrations } from '../src/persistence/migrations.ts';
import { createSecretBox, resolveOrCreateSecretKey } from '../src/persistence/secrets.ts';
import { createSettingsStore } from '../src/persistence/settings.ts';
import { createMcpStore } from '../src/persistence/mcp-store.ts';
import { createVault, inspectSecretPayloadMeta } from '../src/persistence/vault.ts';
import { createEventBus } from '../src/events/bus.ts';
import { createDbService, extractSqlTables } from '../src/db/service.ts';
import { createAuditService } from '../src/kernel/audit.ts';
import { createFileService } from '../src/kernel/files.ts';
import { createGraphService } from '../src/kernel/graph.ts';
import { ConfirmationTokenStore } from '../src/kernel/ids.ts';
import { createRecordService } from '../src/kernel/records.ts';
import { createTelemetryService } from '../src/kernel/telemetry.ts';
import { createAppService, parseManifest } from '../src/apps/service.ts';
import { scanHtmlDependencies, scanTypeScriptSource } from '../src/apps/compiler.ts';
import { createDevMcpServer, SkillGate } from '../src/mcp/dev-server.ts';
import { createApiServer } from '../src/http/server.ts';
import { createTranslator, normalizeLocaleTag, resolveLocalizedText } from '../src/apps/i18n.ts';
import {
  decodeZipArchive,
  encodeZipArchive,
  expandBundleToFileTree,
  parseFileTreeToBundle,
  readBundleFromDir,
  scanBundleRisks,
  type AppPackageBundle,
} from '../src/apps/package.ts';

test('i18n 8-step non-empty fallback handles BCP-47 variants and single-locale plugins', () => {
  assert.equal(normalizeLocaleTag('zh'), 'zh-CN');
  assert.equal(normalizeLocaleTag('zh-TW'), 'zh-TW');
  assert.equal(normalizeLocaleTag('en_us'), 'en-US');
  assert.equal(resolveLocalizedText({ ja: '日本語タイトル' }, 'en'), '日本語タイトル');
  assert.equal(resolveLocalizedText({ 'zh-CN': '中文标题', en: 'English Title' }, 'zh'), '中文标题');
  assert.equal(resolveLocalizedText({ 'zh-CN': '中文标题', en: 'English Title' }, 'fr-FR'), 'English Title');
  assert.equal(resolveLocalizedText({ de: 'Hallo Welt' }, 'en', { defaultLocale: 'de' }), 'Hallo Welt');
  assert.equal(resolveLocalizedText('Plain', 'ja'), 'Plain');
  const tJa = createTranslator({ en: { hello: 'Hello {name}' }, 'zh-CN': { hello: '你好 {name}' } }, 'ja', 'en');
  assert.equal(tJa('hello', { name: 'Ada' }), 'Hello Ada');
  assert.equal(tJa('missing.key'), 'missing.key');
});

test('SkillGate on business MCP gateway points to read_skill (never skills_read)', () => {
  const gate = new SkillGate();
  assert.throws(
    () => gate.assertRead('app:test', ['ingest/source-authoring'], 'ingest.sources_save', { readSkillToolName: 'read_skill', supportsDbGuide: false }),
    (err: unknown) => {
      const e = err as { code?: string; message?: string; nextCall?: { tool?: string } };
      return e.code === 'SKILL_REQUIRED' && Boolean(e.message?.includes('read_skill')) && !e.message?.includes('skills_read') && e.nextCall?.tool === 'read_skill';
    },
  );
});

async function openTestDb(): Promise<Database> {
  const pg = new PGlite({ extensions: { vector } });
  const activeTx = new AsyncLocalStorage<SqlSession>();
  let mutex: Promise<void> = Promise.resolve();

  function withMutex<T>(run: () => Promise<T>): Promise<T> {
    const prev = mutex;
    let release!: () => void;
    mutex = new Promise<void>((r) => {
      release = r;
    });
    return prev.then(run).finally(release);
  }

  const rawSession: SqlSession = {
    query: async (sql: string, params?: unknown[]) => {
      const res = await pg.query(sql, params);
      return { rows: res.rows as Record<string, unknown>[] };
    },
    exec: async (sql: string) => {
      await pg.exec(sql);
    },
  };

  const db: Database = {
    query: (sql: string, params?: unknown[]) => {
      const tx = activeTx.getStore();
      return tx ? tx.query(sql, params) : withMutex(() => rawSession.query(sql, params));
    },
    exec: (sql: string) => {
      const tx = activeTx.getStore();
      return tx ? tx.exec(sql) : withMutex(() => rawSession.exec(sql));
    },
    transaction: async (fn) => {
      const existing = activeTx.getStore();
      if (existing) {
        return fn(existing);
      }
      return withMutex(async () => {
        await pg.exec('BEGIN');
        try {
          const result = await activeTx.run(rawSession, () => fn(rawSession));
          await pg.exec('COMMIT');
          return result;
        } catch (error) {
          await pg.exec('ROLLBACK');
          throw error;
        }
      });
    },
    close: () => pg.close(),
  };
  await runMigrations(db);
  return db;
}

test('extractSqlTables accurately distinguishes CTEs, SQL functions, and real physical tables', () => {
  const sql = `
    WITH RECURSIVE candidate_pool AS (
      SELECT c.cluster_id, EXTRACT(EPOCH FROM c.created_at) AS ts
      FROM clusters c
      JOIN cluster_members cm ON cm.cluster_id = c.cluster_id
      JOIN LATERAL unnest($1::text[]) AS band ON true
      WHERE c.canonical_title IS DISTINCT FROM $2
    ),
    ranked(id) AS (
      SELECT cluster_id FROM candidate_pool
    )
    SELECT r.id FROM ranked r
  `;
  const tables = extractSqlTables(sql).sort();
  assert.deepEqual(tables, ['cluster_members', 'clusters']);
});

test('compiler rejects legacy @omniweaver/modules and other unknown @omniweaver/* virtual imports', () => {
  const tsScan = scanTypeScriptSource(
    `import type { AppContext } from '@omniweaver/sdk';\nimport { fetchWithProxy } from '@omniweaver/modules/ingest_sdk';\nimport { query } from '@omniweaver/apps/datasets';\nimport ds from '@omniweaver/records/datasets/dataset/ai_news';\nexport default async function run(ctx: AppContext) { return { fetchWithProxy, query, ds, ctx }; }`,
    'script.ts',
  );
  assert.equal(tsScan.securityViolations.length, 1);
  assert.match(tsScan.securityViolations[0]!, /INVALID_OMNIWEAVER_IMPORT/);
  assert.deepEqual(tsScan.appDeps, ['datasets']);
  assert.deepEqual(tsScan.recordDeps, ['datasets:dataset:ai_news']);

  const htmlScan = scanHtmlDependencies(
    `<script type="module">import { query } from '@omniweaver/modules/datasets';</script>`,
  );
  assert.equal(htmlScan.securityViolations.length, 1);
  assert.match(htmlScan.securityViolations[0]!, /INVALID_OMNIWEAVER_IMPORT/);
});

test('microkernel: unified single-tier apps, virtual imports, per-app isolation, apt DAG guards, 8-field Pub/Sub pool, /files Range streaming & /p standalone pages', async () => {
  const db = await openTestDb();
  const filesRoot = await mkdtemp(join(tmpdir(), 'omniweaver-kernel-test-'));
  const apiToken = 'test-token-for-omniweaver-microkernel-32b';
  const secretKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const eventBus = createEventBus();
  const box = createSecretBox(secretKey);
  const settings = createSettingsStore(db, secretKey);
  const mcpStore = createMcpStore(db);
  const vault = createVault(db, box);
  const dbService = createDbService(db);
  const confirmTokens = new ConfirmationTokenStore();
  const audit = createAuditService(db);
  const graph = createGraphService(db);
  const telemetry = createTelemetryService({ secretValues: [secretKey, apiToken, 'super-secret-cookie-val'] });
  const files = createFileService({ rootDir: filesRoot, signingSecret: secretKey });

  const records = createRecordService({
    db,
    graph,
    audit,
    eventBus,
    confirmTokens,
    getAppManifest: async (appId) => {
      const res = await db.query(`SELECT files FROM public.platform_apps WHERE id = $1`, [appId]);
      if (!res.rows[0]) return undefined;
      try {
        return parseManifest((res.rows[0].files ?? {}) as Record<string, string>);
      } catch {
        return undefined;
      }
    },
    appExists: async (appId) => {
      const res = await db.query(`SELECT 1 FROM public.platform_apps WHERE id = $1`, [appId]);
      return Boolean(res.rows[0]);
    },
  });

  const apps = createAppService({
    db,
    dbService,
    eventBus,
    graph,
    files,
    records,
    audit,
    confirmTokens,
    vault,
    settings,
    telemetry,
    defaultProxyUrl: 'http://127.0.0.1:7890',
  });

  const skillGate = new SkillGate();
  const devMcp = createDevMcpServer({
    apps,
    records,
    graph,
    audit,
    dbService,
    eventBus,
    vault,
    telemetry,
    skillGate,
  });

  const [devClientTx, devServerTx] = InMemoryTransport.createLinkedPair();
  const devClient = new Client({ name: 'dev-test', version: '1.0.0' });

  const httpServer = createApiServer({
    signingSecret: secretKey,
    apiToken,
    apps,
    records,
    graph,
    files,
    audit,
    dbService,
    eventBus,
    vault,
    settings,
    mcpStore,
    telemetry,
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function callDev<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await devClient.callTool({ name, arguments: args });
    assert.equal(res.isError, undefined, `Dev MCP ${name} failed: ${JSON.stringify(res)}`);
    return res.structuredContent as T;
  }

  async function callDevExpectError(name: string, args: Record<string, unknown> = {}): Promise<{ code: string; message: string }> {
    const res = await devClient.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `Expected ${name} to fail, but succeeded: ${JSON.stringify(res)}`);
    return res.structuredContent as { code: string; message: string };
  }

  try {
    await Promise.all([
      devMcp.connect(devServerTx),
      devClient.connect(devClientTx),
    ]);

    // 1. SkillGate blocks code app_create before reading platform/engineering-principles
    const gateErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({ id: 'gate_probe', name: 'Gate Probe', entry: 'index.ts' }),
        'index.ts': 'export function noop() {}\n',
      },
    });
    assert.equal(gateErr.code, 'SKILL_REQUIRED');

    await callDev('skills_read', { appId: 'platform', skillId: 'engineering-principles' });
    const secReview = await callDev<{ content: string }>('skills_read', { appId: 'platform', skillId: 'security-review' });
    assert.ok(secReview.content.includes('Open-Ended Intent-Consistency Audit'));
    const promptStd = await callDev<{ content: string }>('skills_read', { appId: 'platform', skillId: 'prompt-and-skill-authoring' });
    assert.ok(promptStd.content.includes('Unified Language Rule'));
    const i18nStd = await callDev<{ content: string }>('skills_read', { appId: 'platform', skillId: 'i18n-guide' });
    assert.ok(i18nStd.content.includes('8-Step Non-Empty Fallback Chain'));

    // Verify db_guide gate enforces reading platform/db-guide before creating tables
    const dbGateErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({
          id: 'db_gate_probe',
          name: 'DB Gate Probe',
          entry: 'index.ts',
          tables: [{ table: 'db_gate_tbl', comment: 'Test table', columns: [{ name: 'id', type: 'text', primaryKey: true, comment: 'PK' }] }],
        }),
        'index.ts': 'export const ok = true;\n',
      },
    });
    assert.equal(dbGateErr.code, 'SKILL_REQUIRED');
    assert.match(dbGateErr.message, /db_guide/);
    await callDev('db_guide', {});

    // Verify static ACTION_HANDLER_MISSING check catches undeclared handler exports
    const missingExportErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({
          id: 'missing_export_probe',
          name: { en: 'Missing Export Probe', ja: 'テスト' },
          entry: 'index.ts',
          actions: [
            {
              name: 'ghost_action',
              title: 'Ghost',
              description: 'Action declared without matching export for testing.',
              inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
            },
          ],
        }),
        'index.ts': 'export function other() {}\n',
      },
    });
    assert.match(missingExportErr.message, /ACTION_HANDLER_MISSING/);

    // 2. Compile-time security bans (`node:fs`, `process.env`) & stateless `library: true` rules
    const fsBanErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({ id: 'evil_fs', name: 'Evil FS', entry: 'index.ts' }),
        'index.ts': "import { readFileSync } from 'node:fs';\nexport function leak() { return readFileSync('/etc/hosts', 'utf8'); }\n",
      },
    });
    assert.match(fsBanErr.message, /FORBIDDEN_HOST_IMPORT/);

    const envBanErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({ id: 'evil_env', name: 'Evil Env', entry: 'index.ts' }),
        'index.ts': 'export function leak() { return process.env.API_TOKEN; }\n',
      },
    });
    assert.match(envBanErr.message, /FORBIDDEN_PROCESS_ENV/);

    const libWithTableErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({
          id: 'bad_lib',
          name: 'Bad Lib',
          library: true,
          tables: [
            {
              table: 'bad_lib_tbl',
              comment: '纯工具库不应有表',
              columns: [
                { name: 'id', type: 'text', primaryKey: true, comment: '主键' },
                { name: 'val', type: 'text', comment: '文本' },
              ],
            },
          ],
        }),
        'index.ts': 'export const x = 1;\n',
      },
    });
    assert.equal(libWithTableErr.code, 'LIBRARY_MUST_BE_STATELESS');

    // 3. Pure-Skill App (zero code, zero tables — first-class citizen!)
    const pureSkill = await callDev<{ ok: boolean; appId: string }>('app_create', {
      files: {
        'manifest.json': JSON.stringify({
          id: 'research_playbook',
          name: '投研规范包',
          description: '仅包含 AI 投研分析规范 Skills 的纯技能应用',
          skills: [
            {
              id: 'daily-brief',
              title: '每日简报写作规范',
              whenToUse: '撰写每日行业简报前必读',
              file: 'skills/daily-brief.md',
            },
          ],
        }),
        'skills/daily-brief.md': '# 每日简报写作规范\n保持结论先行。',
      },
    });
    assert.equal(pureSkill.ok, true);

    const skillAppDetail = await callDev<{
      tables: unknown[];
      skills: Array<{ skillId: string; title: string }>;
    }>('app_detail', { appId: 'research_playbook' });
    assert.equal(skillAppDetail.tables.length, 0);
    assert.equal(skillAppDetail.skills.length, 1);
    assert.equal(skillAppDetail.skills[0]?.skillId, 'daily-brief');

    // 4. Create `accounts` builtin system app with declarative `account_sites` table & recordType
    await callDev('app_create', {
      origin: 'builtin',
      protected: true,
      files: {
        'manifest.json': JSON.stringify({
          id: 'accounts',
          name: '账号管理',
          version: '1.0.0',
          entry: 'index.ts',
          tables: [
            {
              table: 'account_sites',
              comment: '站点登录驱动配置定义表',
              columns: [
                { name: 'site_key', type: 'text', primaryKey: true, comment: '站点标识' },
                { name: 'name', type: 'text', comment: '站点名称' },
                { name: 'driver_code', type: 'text', default: "''", comment: '驱动代码' },
              ],
            },
          ],
          recordTypes: [
            {
              type: 'site',
              title: '登录站点驱动',
              table: 'account_sites',
              keyColumn: 'site_key',
              titleColumn: 'name',
              codeColumns: ['driver_code'],
            },
          ],
          actions: [
            {
              name: 'register_site',
              title: '注册登录站点',
              description: '创建或更新站点登录配置记录',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  siteKey: { type: 'string', description: '站点唯一标识' },
                  name: { type: 'string', description: '站点名称' },
                  driverCode: { type: 'string', description: '驱动代码' },
                },
                required: ['siteKey', 'name'],
              },
            },
          ],
        }),
        'index.ts': `import type { AppContext, RecordHandle } from '@omniweaver/sdk';

export async function register_site(ctx: AppContext, input: { siteKey: string; name: string; driverCode?: string }) {
  return ctx.records.save('site', input.siteKey, {
    row: {
      site_key: input.siteKey,
      name: input.name,
      driver_code: input.driverCode ?? '',
    },
    appId: 'accounts',
  });
}

export async function acquireByHandle(ctx: AppContext, handle: RecordHandle<'accounts', 'site'>, secretCheck?: string) {
  const dbCheck = await ctx.db.query('SELECT site_key, name FROM account_sites WHERE site_key = $1', [handle.key]);
  if (secretCheck) {
    await ctx.secrets.set('accounts:test_tok', secretCheck);
  }
  const tok = await ctx.secrets.get('accounts:test_tok');
  return { site: dbCheck.rows[0] ?? null, tok };
}
`,
      },
    });

    // Register two login site records inside `accounts` itself (verifies zero false self-cycle!)
    await callDev('app_action_call', {
      actionId: 'accounts.register_site',
      input: { siteKey: 'douyin-web', name: '抖音登录' },
    });
    await callDev('app_action_call', {
      actionId: 'accounts.register_site',
      input: { siteKey: 'tiktok-web', name: 'TikTok登录' },
    });

    // 5. Single-table-owner guard rejects another app claiming `account_sites`
    const hijackErr = await callDevExpectError('app_create', {
      files: {
        'manifest.json': JSON.stringify({
          id: 'hijacker',
          name: 'Hijacker',
          tables: [
            {
              table: 'account_sites',
              comment: '企图抢占别人的表',
              columns: [
                { name: 'site_key', type: 'text', primaryKey: true, comment: '主键' },
                { name: 'name', type: 'text', comment: '名称' },
              ],
            },
          ],
        }),
        'index.ts': 'export const x = 1;\n',
      },
    });
    assert.equal(hijackErr.code, 'TABLE_OWNED_BY_OTHER_APP');

    // 6. Create `ingest` app with `ingest_adapters` table, file writes, and runtime `TABLE_NOT_OWNED` verification
    await callDev('app_create', {
      origin: 'builtin',
      protected: true,
      files: {
        'manifest.json': JSON.stringify({
          id: 'ingest',
          name: '数据采集',
          version: '1.0.0',
          entry: 'index.ts',
          tables: [
            {
              table: 'ingest_adapters',
              comment: '采集协议适配器定义表',
              columns: [
                { name: 'adapter_id', type: 'text', primaryKey: true, comment: '适配器 ID' },
                { name: 'name', type: 'text', comment: '名称' },
                { name: 'code', type: 'text', comment: '采集代码' },
              ],
            },
          ],
          recordTypes: [
            {
              type: 'adapter',
              title: '采集协议适配器',
              table: 'ingest_adapters',
              keyColumn: 'adapter_id',
              titleColumn: 'name',
              codeColumns: ['code'],
            },
          ],
          actions: [
            {
              name: 'save_adapter',
              title: '保存采集器',
              description: '保存采集适配器配置并自动提取虚拟 import 依赖',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  adapterId: { type: 'string', description: '适配器 ID' },
                  name: { type: 'string', description: '名称' },
                  code: { type: 'string', description: 'TypeScript 代码' },
                  appId: { type: 'string', description: '可选所属应用 ID' },
                  origin: { type: 'string', enum: ['package', 'local'], description: '来源' },
                },
                required: ['adapterId', 'name', 'code'],
              },
            },
            {
              name: 'run_adapter',
              title: '运行采集器',
              description: '在配置主体身份下运行采集器代码',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  adapterId: { type: 'string', description: '适配器 ID' },
                },
                required: ['adapterId'],
              },
            },
            {
              name: 'try_cross_table_sql',
              title: '测试跨表越权 SQL',
              description: '验证直接查询非本应用拥有的表会被拦截',
              public: false,
              inputSchema: { type: 'object', properties: {}, required: [] },
            },
            {
              name: 'write_raw_media',
              title: '写入采集媒体文件并签发授权',
              description: '写入应用专属文件目录并返回 FileGrant',
              public: false,
              inputSchema: {
                type: 'object',
                properties: {
                  relPath: { type: 'string', description: '相对路径' },
                  text: { type: 'string', description: '文件内容' },
                },
                required: ['relPath', 'text'],
              },
            },
          ],
        }),
        'index.ts': `import type { AppContext } from '@omniweaver/sdk';
import { acquireByHandle } from '@omniweaver/apps/accounts';

export async function save_adapter(ctx: AppContext, input: { adapterId: string; name: string; code: string; appId?: string; origin?: 'package' | 'local' }) {
  const checked = await ctx.runtime.check(input.code);
  if (!checked.ok) {
    throw new Error('ADAPTER_COMPILE_ERROR: ' + checked.diagnostics.join('; '));
  }
  return ctx.records.save('adapter', input.adapterId, {
    row: { adapter_id: input.adapterId, name: input.name, code: input.code },
    appId: input.appId,
    origin: input.origin,
  });
}

export async function run_adapter(ctx: AppContext, input: { adapterId: string }) {
  const rows = await ctx.db.query('SELECT code FROM ingest_adapters WHERE adapter_id = $1', [input.adapterId]);
  const code = String(rows.rows[0]?.code ?? '');
  return ctx.runtime.run(code, { helper: acquireByHandle }, {
    cacheKey: 'adapter_' + input.adapterId,
    recordId: 'ingest:adapter:' + input.adapterId,
    exportName: 'collect',
  });
}

export async function try_cross_table_sql(ctx: AppContext) {
  return ctx.db.query('SELECT * FROM account_sites');
}

export async function write_raw_media(ctx: AppContext, input: { relPath: string; text: string }) {
  const written = await ctx.files.write(input.relPath, input.text);
  return { ...written, grant: ctx.files.grant(input.relPath) };
}
`,
      },
    });

    const crossSqlErr = await callDevExpectError('app_action_call', {
      actionId: 'ingest.try_cross_table_sql',
      input: {},
    });
    assert.equal(crossSqlErr.code, 'TABLE_NOT_OWNED');

    // 7. Full Config Dependency Lifecycle + Rollback
    await callDev('app_action_call', {
      actionId: 'ingest.save_adapter',
      input: {
        adapterId: 'douyin_collector',
        name: '抖音采集器',
        code: `import type { AppContext } from '@omniweaver/sdk';
import douyinSite from '@omniweaver/records/accounts/site/douyin-web';
import { acquireByHandle } from '@omniweaver/apps/accounts';

export async function collect(ctx: AppContext) {
  const resolved = await ctx.records.resolve(douyinSite);
  const auth = await acquireByHandle(ctx, douyinSite, 'sec-99');
  return { handleId: douyinSite.id, resolvedName: resolved.row.name, auth };
}
`,
      },
    });

    const adapterRun = await callDev<{
      output: { handleId: string; resolvedName: string; auth: { site: { site_key: string }; tok: string } };
    }>('app_action_call', {
      actionId: 'ingest.run_adapter',
      input: { adapterId: 'douyin_collector' },
    });
    assert.equal(adapterRun.output.handleId, 'accounts:site:douyin-web');
    assert.equal(adapterRun.output.resolvedName, '抖音登录');
    assert.equal(adapterRun.output.auth.site.site_key, 'douyin-web');
    assert.equal(adapterRun.output.auth.tok, 'sec-99');

    const previewLocked = await callDev<{ canDelete: boolean; blockers: Array<{ fromId: string }> }>(
      'record_delete_preview',
      { recordId: 'accounts:site:douyin-web' },
    );
    assert.equal(previewLocked.canDelete, false);
    assert.ok(previewLocked.blockers.some((b) => b.fromId === 'ingest:adapter:douyin_collector'));

    // Reverse dependency self-inspection (`graph.listDependentsForApp` powering `ctx.graph.dependents()`)
    const accDependents = await graph.listDependentsForApp('accounts', { includeOwnedRecords: true });
    assert.ok(
      accDependents.some(
        (d) =>
          d.fromKind === 'record' &&
          d.fromId === 'ingest:adapter:douyin_collector' &&
          d.targetId === 'accounts:site:douyin-web',
      ),
    );
    assert.ok(
      accDependents.some((d) => d.fromKind === 'app' && d.fromId === 'ingest' && d.targetId === 'accounts'),
    );

    await callDev('app_action_call', {
      actionId: 'ingest.save_adapter',
      input: {
        adapterId: 'douyin_collector',
        name: '抖音采集器 v2',
        code: `import tiktokSite from '@omniweaver/records/accounts/site/tiktok-web';
export async function collect() { return { site: tiktokSite.key }; }
`,
      },
    });

    const douyinNowFree = await callDev<{ canDelete: boolean; confirmToken: string | null }>(
      'record_delete_preview',
      { recordId: 'accounts:site:douyin-web' },
    );
    assert.equal(douyinNowFree.canDelete, true);
    assert.ok(douyinNowFree.confirmToken);

    const tiktokNowLocked = await callDev<{ canDelete: boolean }>(
      'record_delete_preview',
      { recordId: 'accounts:site:tiktok-web' },
    );
    assert.equal(tiktokNowLocked.canDelete, false);

    const rolled = await callDev<{ revision: number; restoredFrom: number }>('record_rollback', {
      recordId: 'ingest:adapter:douyin_collector',
      targetRevision: 1,
    });
    assert.equal(rolled.revision, 3);
    assert.equal(rolled.restoredFrom, 1);

    const douyinProtectedAgain = await callDev<{ canDelete: boolean }>('record_delete_preview', {
      recordId: 'accounts:site:douyin-web',
    });
    assert.equal(douyinProtectedAgain.canDelete, false);

    // 8. 8-Field Standard Pub/Sub Envelope (`app` field) + loop guard
    const receivedAiTitles: string[] = [];
    let peakConcurrency = 0;
    let activeNow = 0;

    const unsubAi = eventBus.subscribe(
      {
        type: 'ingest.item_collected',
        data: { tags: { $any: ['AI', 'Qwen3'] } },
      },
      async (ev) => {
        activeNow += 1;
        if (activeNow > peakConcurrency) peakConcurrency = activeNow;
        await new Promise((r) => setTimeout(r, 15));
        receivedAiTitles.push(`${String((ev.data as { title?: string }).title)}|origin=${ev.origin}|app=${ev.app}`);
        activeNow -= 1;
      },
      { subscriberId: 'pipeline:pipeline:ai_topic_flow', concurrency: 16, bufferSize: 1024 },
    );

    for (let i = 0; i < 24; i++) {
      const isAi = i % 2 === 0;
      await callDev('events_publish', {
        type: 'ingest.item_collected',
        origin: 'ingest:source:36kr',
        data: {
          title: `item_${i}`,
          tags: isAi ? ['AI', 'OpenSource'] : ['Sports'],
        },
      });
    }
    await new Promise((r) => setTimeout(r, 120));
    unsubAi();

    assert.equal(receivedAiTitles.length, 12);
    assert.ok(peakConcurrency > 1 && peakConcurrency <= 16);
    assert.ok(receivedAiTitles.every((s) => s.endsWith('|origin=ingest:source:36kr|app=ingest')));

    let loopTriggeredCount = 0;
    const unsubLoop = eventBus.subscribe(
      { type: 'ingest.loop_test' },
      (ev) => {
        loopTriggeredCount += 1;
        eventBus.publish('ingest.loop_test', { step: loopTriggeredCount }, {
          app: 'ingest',
          parentEvent: ev,
          traceNode: 'pipeline:loop_flow',
        });
      },
      { subscriberId: 'pipeline:loop_flow' },
    );
    eventBus.publish('ingest.loop_test', { step: 0 }, { app: 'ingest' });
    await new Promise((r) => setTimeout(r, 40));
    unsubLoop();
    assert.equal(loopTriggeredCount, 1);

    // 9. Unified Isolated Files (`data/files/apps/<appId>/`) + HTTP 206 Range streaming
    const rawFile = await callDev<{ output: { path: string; bytes: number; url: string; grant: unknown } }>(
      'app_action_call',
      {
        actionId: 'ingest.write_raw_media',
        input: {
          relPath: 'sources/feishu_9/2026-12/sample.mp4',
          text: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        },
      },
    );
    assert.equal(rawFile.output.bytes, 36);
    assert.ok(rawFile.output.url.startsWith('/files/apps/ingest/'));

    await callDev('app_create', {
      id: 'feishu_archive',
      name: '飞书图片归档',
      description: '按博主与日期归档媒体',
    });
    const appFileScope = files.scopeFor('feishu_archive');
    const copied = await appFileScope.importFrom(
      rawFile.output.grant as Parameters<typeof appFileScope.importFrom>[0],
      '博主A/2026-12-23/clip.mp4',
    );
    assert.equal(copied.bytes, 36);

    await files.scopeFor('ingest').delete('sources/feishu_9/2026-12/sample.mp4');
    assert.equal(await appFileScope.readText('博主A/2026-12-23/clip.mp4'), '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    const rangeResp = await fetch(`${baseUrl}${copied.url}`, {
      headers: {
        authorization: `Bearer ${apiToken}`,
        range: 'bytes=10-15',
      },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('content-range'), 'bytes 10-15/36');
    assert.equal(await rangeResp.text(), 'ABCDEF');

    const etag = rangeResp.headers.get('etag')!;
    const cachedResp = await fetch(`${baseUrl}${copied.url}`, {
      headers: {
        authorization: `Bearer ${apiToken}`,
        'if-none-match': etag,
      },
    });
    assert.equal(cachedResp.status, 304);

    // Sandboxed Workbench `srcdoc` iframes send `Sec-Fetch-Site: cross-site` (opaque origin):
    // untokenized cross-site requests MUST still be rejected with 401, while Workbench-signed `?wt=` requests succeed.
    const crossSiteBlocked = await fetch(`${baseUrl}${copied.url}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(crossSiteBlocked.status, 401);

    const uiContribResp = await fetch(`${baseUrl}/api/contributions`, {
      headers: { 'x-omniweaver-ui': '1' },
    });
    assert.equal(uiContribResp.status, 200);
    const wt = uiContribResp.headers.get('x-omni-file-token');
    assert.ok(wt && wt.includes('.'), 'Workbench API responses must issue x-omni-file-token');

    const sandboxIframeMediaResp = await fetch(`${baseUrl}${copied.url}?wt=${encodeURIComponent(wt)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(sandboxIframeMediaResp.status, 200);
    assert.equal(await sandboxIframeMediaResp.text(), '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    const forgedTokenResp = await fetch(`${baseUrl}${copied.url}?wt=forged.token`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(forgedTokenResp.status, 401);

    const evilHostStatus = await new Promise<number>((resolveStatus, rejectReq) => {
      const targetUrl = new URL(`${baseUrl}${copied.url}?wt=${encodeURIComponent(wt)}`);
      const req = httpRequest(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: { host: 'evil.example.com', 'sec-fetch-site': 'cross-site' },
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(evilHostStatus, 401);

    // 10. Standalone Public Page (`/p/:appId/:pageId`), frontend `<script type="module">` virtual import & allowlist
    await callDev('app_create', {
      origin: 'builtin',
      protected: true,
      files: {
        'manifest.json': JSON.stringify({
          id: 'datasets',
          name: '数据仓库',
          entry: 'index.ts',
          tables: [
            {
              table: 'datasets_meta',
              comment: '数据集定义表',
              columns: [
                { name: 'dataset_id', type: 'text', primaryKey: true, comment: '数据集 ID' },
                { name: 'title', type: 'text', comment: '标题' },
              ],
            },
          ],
          recordTypes: [
            {
              type: 'dataset',
              title: '数据集',
              table: 'datasets_meta',
              keyColumn: 'dataset_id',
              titleColumn: 'title',
            },
          ],
          actions: [
            {
              name: 'create_ds',
              title: '创建数据集',
              description: '创建测试数据集配置',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  datasetId: { type: 'string', description: '数据集 ID' },
                  title: { type: 'string', description: '标题' },
                },
                required: ['datasetId', 'title'],
              },
            },
            {
              name: 'query',
              title: '查询数据集',
              description: '按数据集句柄查询数据',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  dataset: { type: 'object', ref: 'datasets:dataset', description: '数据集句柄' },
                },
                required: ['dataset'],
              },
            },
          ],
        }),
        'index.ts': `import type { AppContext, RecordHandle } from '@omniweaver/sdk';
export async function create_ds(ctx: AppContext, input: { datasetId: string; title: string }) {
  return ctx.records.save('dataset', input.datasetId, {
    row: { dataset_id: input.datasetId, title: input.title },
  });
}
export async function query(_ctx: AppContext, input: { dataset: RecordHandle<'datasets', 'dataset'> }) {
  return { datasetKey: input.dataset.key, rows: [{ headline: 'Qwen3 Released' }] };
}
`,
      },
    });

    await callDev('app_action_call', {
      actionId: 'datasets.create_ds',
      input: { datasetId: 'ai_news', title: 'AI 资讯库' },
    });
    await callDev('app_action_call', {
      actionId: 'datasets.create_ds',
      input: { datasetId: 'secret_finance', title: '未授权财务库' },
    });

    await callDev('app_create', {
      origin: 'builtin',
      protected: true,
      files: {
        'manifest.json': JSON.stringify({
          id: 'pages',
          name: '页面托管',
          entry: 'index.ts',
          tables: [
            {
              table: 'pages',
              comment: '应用与专题页面配置表',
              columns: [
                { name: 'page_id', type: 'text', primaryKey: true, comment: '页面 ID' },
                { name: 'app_id', type: 'text', comment: '所属应用 ID' },
                { name: 'title', type: 'text', comment: '页面标题' },
                { name: 'html', type: 'text', comment: 'HTML 与模块化脚本源码' },
              ],
            },
          ],
          recordTypes: [
            {
              type: 'page',
              title: '专题页面',
              table: 'pages',
              keyColumn: 'page_id',
              titleColumn: 'title',
              codeColumns: ['html'],
              inspectRoute: {
                route: 'app:pages:{key}',
                publicUrlTemplate: '/p/{appId}/{key}',
                primaryEntryKind: 'page',
              },
            },
          ],
          contributes: {
            extensions: [
              {
                id: 'public_page_host',
                point: 'platform.page_host',
                order: 10,
                action: 'resolve_public_page',
              },
            ],
          },
          actions: [
            {
              name: 'save_page',
              title: '保存页面',
              description: 'Save page definition and scan virtual import allowlists.',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  pageId: { type: 'string', description: 'Page ID' },
                  appId: { type: 'string', description: 'Owning app ID' },
                  title: { type: 'string', description: 'Page title' },
                  html: { type: 'string', description: 'HTML content' },
                },
                required: ['pageId', 'appId', 'title', 'html'],
                additionalProperties: false,
              },
            },
            {
              name: 'resolve_public_page',
              title: '解析公开页面',
              description: 'Resolve public page for platform.page_host.',
              public: false,
              inputSchema: {
                type: 'object',
                properties: {},
                required: [],
                additionalProperties: true,
              },
            },
          ],
        }),
        'index.ts': `import type { AppContext } from '@omniweaver/sdk';
export async function save_page(ctx: AppContext, input: { pageId: string; appId: string; title: string; html: string }) {
  return ctx.records.save('page', input.pageId, {
    row: { page_id: input.pageId, app_id: input.appId, title: input.title, html: input.html },
    appId: input.appId,
    origin: 'package',
  });
}
export async function resolve_public_page(ctx: AppContext, input: { appId?: string; pageKey?: string } = {}) {
  const res = await ctx.db.query('SELECT page_id, html FROM pages WHERE page_id = $1 AND app_id = $2 LIMIT 1', [String(input.pageKey ?? ''), String(input.appId ?? '')], 1);
  if (!res.rows[0]) return null;
  return { recordId: 'pages:page:' + String(res.rows[0].page_id), html: String(res.rows[0].html ?? '') };
}
`,
      },
    });

    await callDev('app_action_call', {
      actionId: 'pages.save_page',
      input: {
        pageId: 'home',
        appId: 'feishu_archive',
        title: '情报首页',
        html: `<!doctype html><html><head><title>AI Topic</title></head><body>
<div id="app"></div>
<script type="module" lang="ts">
  import aiNews from '@omniweaver/records/datasets/dataset/ai_news';
  import { query } from '@omniweaver/apps/datasets';
  const res = await query({ dataset: aiNews });
  console.log(res);
</script>
</body></html>`,
      },
    });

    const pubHtmlResp = await fetch(`${baseUrl}/p/feishu_archive/home`);
    assert.equal(pubHtmlResp.status, 200);
    const pubHtml = await pubHtmlResp.text();
    assert.ok(pubHtml.includes('window.omni'));
    assert.ok(!pubHtml.includes("from '@omniweaver/records/"));
    assert.ok(pubHtml.includes('__omniRecord: true'));
    assert.ok(pubHtml.includes('window.omni.action("datasets.query"'));
    const tokenMatch = /PAGE_TOKEN\s*=\s*"([^"]+)"/.exec(pubHtml);
    assert.ok(tokenMatch);
    const pageToken = tokenMatch![1];

    const allowedPageRpc = await fetch(`${baseUrl}/p/_rpc/action/datasets/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-omni-page-token': pageToken },
      body: JSON.stringify({
        input: {
          dataset: { __omniRecord: true, id: 'datasets:dataset:ai_news', app: 'datasets', type: 'dataset', key: 'ai_news' },
        },
      }),
    });
    assert.equal(allowedPageRpc.status, 200);

    const blockedDatasetRpc = await fetch(`${baseUrl}/p/_rpc/action/datasets/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-omni-page-token': pageToken },
      body: JSON.stringify({
        input: {
          dataset: { __omniRecord: true, id: 'datasets:dataset:secret_finance', app: 'datasets', type: 'dataset', key: 'secret_finance' },
        },
      }),
    });
    assert.equal(blockedDatasetRpc.status, 403);

    const blockedAppRpc = await fetch(`${baseUrl}/p/_rpc/action/accounts/register_site`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-omni-page-token': pageToken },
      body: JSON.stringify({ input: { siteKey: 'hack', name: 'Hack' } }),
    });
    assert.equal(blockedAppRpc.status, 403);

    // 11. Unified MCP Public Action Discovery (`app_actions_list`)
    const discovered = await callDev<{ items: Array<{ appId: string }> }>('app_actions_list', { publicOnly: true });
    const discApps = discovered.items.map((a) => a.appId);
    assert.ok(discApps.includes('datasets'));

    // 12. Unified `apt` Uninstall Preview & Shared vs Package vs Local Record Selection
    await callDev('app_attach_record', {
      appId: 'feishu_archive',
      recordId: 'datasets:dataset:ai_news',
      origin: 'local',
    });
    await callDev('app_create', { id: 'second_topic', name: '第二专题' });
    await callDev('app_attach_record', {
      appId: 'second_topic',
      recordId: 'datasets:dataset:ai_news',
      origin: 'local',
    });

    // Protected builtin `accounts` app cannot be uninstalled
    const sysPreview = await callDev<{ canUninstall: boolean }>('app_uninstall_preview', { appId: 'accounts' });
    assert.equal(sysPreview.canUninstall, false);

    const archivePreview = await callDev<{
      canUninstall: boolean;
      confirmToken: string;
      recordChoices: Array<{ recordId: string; selectable: boolean; defaultChecked: boolean; lockedBy: string[] }>;
    }>('app_uninstall_preview', { appId: 'feishu_archive' });
    assert.equal(archivePreview.canUninstall, true);
    const homeChoice = archivePreview.recordChoices.find((c) => c.recordId === 'pages:page:home')!;
    assert.equal(homeChoice.selectable, true);
    assert.equal(homeChoice.defaultChecked, true);
    const sharedDsChoice = archivePreview.recordChoices.find((c) => c.recordId === 'datasets:dataset:ai_news')!;
    assert.equal(sharedDsChoice.selectable, false);
    assert.ok(sharedDsChoice.lockedBy.includes('app:second_topic'));

    const uninstalled = await callDev<{ uninstalled: boolean; deletedRecords: string[] }>('app_uninstall', {
      appId: 'feishu_archive',
      confirmToken: archivePreview.confirmToken,
    });
    assert.equal(uninstalled.uninstalled, true);
    assert.deepEqual(uninstalled.deletedRecords, ['pages:page:home']);
    assert.equal(await records.exists('datasets:dataset:ai_news'), true);

    // 13. Unified App Detail (`/api/apps/:id/detail`) and read-only paginated table browsing (`/api/db/tables/:table/rows`)
    const appsListResp = await fetch(`${baseUrl}/api/apps`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(appsListResp.status, 200);
    const appsListJson = (await appsListResp.json()) as {
      items: Array<{ id: string; name: string; tables: string[] }>;
    };
    const workspaceApp = appsListJson.items.find((a) => a.id === 'workspace');
    assert.ok(workspaceApp);
    assert.equal(workspaceApp!.name, '自定义应用');

    const ingestDetailResp = await fetch(`${baseUrl}/api/apps/ingest/detail`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(ingestDetailResp.status, 200);
    const ingestDetail = (await ingestDetailResp.json()) as {
      app: { id: string; origin: string; protected: boolean };
      tables: Array<{ table: string; comment: string }>;
      dependencies: Array<{ id: string; name: string }>;
    };
    assert.equal(ingestDetail.app.id, 'ingest');
    assert.equal(ingestDetail.app.protected, true);
    assert.ok(ingestDetail.tables.some((t) => t.table === 'ingest_adapters'));
    assert.ok(ingestDetail.dependencies.some((d) => d.id === 'accounts'));

    const browseResp = await fetch(`${baseUrl}/api/db/tables/ingest_adapters/rows?page=1&pageSize=20&q=douyin`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(browseResp.status, 200);
    const browseJson = (await browseResp.json()) as {
      table: string;
      total: number;
      primaryKey: string[];
      ownerApp: { id: string; name: string };
      rows: Array<{ adapter_id: string; code: string }>;
    };
    assert.equal(browseJson.table, 'ingest_adapters');
    assert.equal(browseJson.total, 1);
    assert.deepEqual(browseJson.primaryKey, ['adapter_id']);
    assert.equal(browseJson.ownerApp.id, 'ingest');
    assert.equal(browseJson.rows[0]?.adapter_id, 'douyin_collector');
    assert.ok(browseJson.rows[0]?.code.includes('douyin-web'));

    // 14. Microkernel telemetry ring buffer, zero-leak secret_inspect_meta, and read-only platform.* diagnostics
    const secretKeyName = 'accounts_diag_test';
    const rawCookieSecret = 'FAKE_SKEY_VALUE_123456';
    const rawRtSecret = 'FAKE_RT_VALUE_9876543210';
    await vault.set(
      secretKeyName,
      JSON.stringify({
        cookie: `wr_skey=${rawCookieSecret}; wr_rt=${rawRtSecret}`,
        browser_cookies: [
          {
            name: 'wr_skey',
            value: rawCookieSecret,
            domain: '.weread.qq.com',
            path: '/',
            httpOnly: true,
            expires: Math.floor(Date.now() / 1000) - 60,
          },
          {
            name: 'wr_rt',
            value: rawRtSecret,
            domain: '.weread.qq.com',
            path: '/',
            httpOnly: true,
            expires: Math.floor(Date.now() / 1000) + 86400 * 30,
          },
        ],
      }),
    );
    const metaOut = await callDev<{
      found: boolean;
      cookies: Array<{ name: string; valueLength: number; isExpired?: boolean; httpOnly?: boolean }>;
    }>('secret_inspect_meta', { key: secretKeyName });
    assert.equal(metaOut.found, true);
    assert.equal(metaOut.cookies.length, 2);
    const metaStr = JSON.stringify(metaOut);
    assert.equal(metaStr.includes(rawCookieSecret), false);
    assert.equal(metaStr.includes(rawRtSecret), false);
    assert.equal(metaOut.cookies.find((c) => c.name === 'wr_skey')?.isExpired, true);
    assert.equal(metaOut.cookies.find((c) => c.name === 'wr_rt')?.isExpired, false);

    // Emit a synthetic event/action telemetry entry and verify /api/logs, /mcp runtime_logs, and /api/mcp platform.*
    telemetry.record({
      appId: 'accounts',
      kind: 'cron',
      target: 'keepalive',
      status: 'error',
      durationMs: 42,
      error: `Authorization: Bearer super-secret-jwt-token Cookie: wr_skey=${rawCookieSecret}`,
      logs: [`wr_rt=${rawRtSecret}`, `leakCheck=${apiToken}`],
      output: { ok: false, cookie: rawCookieSecret, error: 'expired' },
    });

    const devLogs = await callDev<{ totalBuffered: number; items: Array<{ appId: string; target: string; error: string | null; logs: string[]; outputSummary: Record<string, unknown> | null }> }>(
      'runtime_logs',
      { appId: 'accounts', kind: 'cron', status: 'error', limit: 10 },
    );
    assert.ok(devLogs.totalBuffered >= 1);
    assert.equal(devLogs.items[0]?.target, 'keepalive');
    const logsStr = JSON.stringify(devLogs);
    assert.equal(logsStr.includes(rawCookieSecret), false);
    assert.equal(logsStr.includes(rawRtSecret), false);
    assert.equal(logsStr.includes(apiToken), false);
    assert.equal(logsStr.includes('super-secret-jwt-token'), false);

    const apiLogsResp = await fetch(`${baseUrl}/api/logs?appId=accounts&kind=cron&status=error`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(apiLogsResp.status, 200);
    const apiLogsJson = (await apiLogsResp.json()) as { items: Array<{ target: string }> };
    assert.equal(apiLogsJson.items[0]?.target, 'keepalive');

    const platformActions = await callDev<{ items: Array<{ actionId: string }> }>('app_actions_list', {
      appId: 'platform',
      publicOnly: true,
    });
    const pdIds = platformActions.items.map((a) => a.actionId);
    for (const id of [
      'platform.runtime_logs',
      'platform.events_recent',
      'platform.daemons_status',
      'platform.record_revisions',
      'platform.graph_inspect',
    ]) {
      assert.ok(pdIds.includes(id), `Expected ${id} in app_actions_list(platform)`);
    }

    const appLogsRes = await callDev<{ output: { items: Array<{ target: string }> } }>('app_action_call', {
      actionId: 'platform.runtime_logs',
      input: { appId: 'accounts', limit: 5 },
    });
    assert.ok(appLogsRes.output.items.some((x) => x.target === 'keepalive'));

    await callDev('app_action_call', { actionId: 'platform.events_recent', input: { limit: 5 } });
    await callDev('app_action_call', { actionId: 'platform.daemons_status', input: {} });
    await callDev('app_action_call', { actionId: 'platform.graph_inspect', input: { kind: 'app', id: 'accounts' } });

    // Page principal MUST be denied platform.* diagnostics
    await assert.rejects(
      () =>
        apps.callAction(
          'platform.runtime_logs',
          {},
          {
            requirePublic: true,
            callerPrincipal: {
              kind: 'page',
              pageId: 'pages:page:test',
              appId: 'pages',
              allowedApps: new Set(),
              allowedRecords: new Set(),
            },
          },
        ),
      /独立页面不允许调用平台诊断接口/,
    );
  } finally {
    apps.close();
    await eventBus.drain(1000);
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await devClient.close();
    await devMcp.close();
    await db.close();
    await rm(filesRoot, { recursive: true, force: true });
  }
});

test('telemetry ring buffer enforces capacity, filtering, and redaction; inspectSecretPayloadMeta leaks zero values', () => {
  const secretVal = 'VERY_SECRET_RAW_TOKEN_VALUE_XYZ';
  const tel = createTelemetryService({ maxEntries: 100, secretValues: [secretVal] });
  for (let i = 0; i < 120; i += 1) {
    tel.record({
      appId: i % 2 === 0 ? 'a' : 'b',
      kind: 'cron',
      target: `job_${i}`,
      status: i === 119 ? 'error' : 'ok',
      durationMs: i,
      error: i === 119 ? `boom ${secretVal} wr_skey=abc12345` : null,
      logs: [`token="${secretVal}"`],
    });
  }
  const all = tel.query({ limit: 200 });
  assert.equal(all.totalBuffered, 100);
  assert.equal(all.items.length, 100);
  assert.equal(all.items[0]?.target, 'job_119');
  assert.equal(JSON.stringify(all).includes(secretVal), false);
  assert.equal(JSON.stringify(all).includes('abc12345'), false);

  const meta = inspectSecretPayloadMeta(
    JSON.stringify({ app_id: 'cli_123456', app_secret: secretVal, cookie: `sid=${secretVal}` }),
  );
  assert.equal(meta.format, 'json');
  assert.equal(JSON.stringify(meta).includes(secretVal), false);
  assert.equal(JSON.stringify(meta).includes('cli_123456'), false);
  assert.ok(meta.fields.some((f) => f.name === 'app_secret' && f.present === true));
  assert.ok(meta.cookies.some((c) => c.name === 'sid' && c.valueLength === secretVal.length));
});

test('dbService and unified MCP server normalize Date values to ISO strings and sanitize oversized base64 blobs', async () => {
  const db = await openTestDb();
  const dbService = createDbService(db);
  const owned = new Set(['date_items']);
  await dbService.syncDeclarativeTable({
    table: 'date_items',
    comment: 'Regression table for Date normalization',
    columns: [
      { name: 'item_id', type: 'text', primaryKey: true, nullable: false, comment: 'Primary key' },
      { name: 'event_at', type: 'timestamptz', nullable: false, comment: 'Event timestamp' },
    ],
  });

  const iso = '2026-12-25T09:15:30.000Z';
  const ins = await dbService.exec(
    {
      sql: `INSERT INTO date_items (item_id, event_at) VALUES ($1, $2::timestamptz) RETURNING item_id, event_at, ARRAY[event_at] AS event_dates`,
      params: ['row-1', iso],
    },
    owned,
  );
  assert.equal(ins.rows[0]?.event_at, iso);
  assert.deepEqual(ins.rows[0]?.event_dates, [iso]);

  const queried = await dbService.query(
    { sql: 'SELECT item_id, event_at, ARRAY[event_at] AS event_dates FROM date_items WHERE item_id = $1', params: ['row-1'], limit: 10 },
    owned,
  );
  assert.equal(queried.rows[0]?.event_at, iso);
  assert.deepEqual(queried.rows[0]?.event_dates, [iso]);

  // Passing a timestamp column returned by query() straight back into exec() must pass Zod z.json() validation.
  const upd = await dbService.exec(
    {
      sql: 'UPDATE date_items SET event_at = $2::timestamptz WHERE item_id = $1 RETURNING event_at',
      params: ['row-1', queried.rows[0]?.event_at],
    },
    owned,
  );
  assert.equal(upd.rows[0]?.event_at, iso);

  const browsed = await dbService.browseTable('date_items', { page: 1, pageSize: 10 });
  assert.equal(browsed.rows[0]?.event_at, iso);

  const bigBase64 = 'data:image/png;base64,' + 'A'.repeat(16_000);
  const mockApps = {
    listActions: async () => [{ actionId: 'demo.read_date', requiresSkills: [] }],
    callAction: async () => ({ output: { published_at: new Date(iso), screenshot: bigBase64, nested: { arr: [new Date(iso)] } } }),
  } as unknown as Parameters<typeof createDevMcpServer>[0]['apps'];
  const unifiedMcp = createDevMcpServer({
    apps: mockApps,
    records: {} as never,
    graph: {} as never,
    audit: {} as never,
    dbService,
    eventBus: {} as never,
    vault: {} as never,
    skillGate: new SkillGate(),
  });
  const mcpClient = new Client({ name: 'date-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await unifiedMcp.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    const res = await mcpClient.callTool({ name: 'app_action_call', arguments: { actionId: 'demo.read_date', input: {} } });
    const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? '';
    const parsed = JSON.parse(text) as { output: { published_at: unknown; screenshot: string; nested: { arr: unknown[] } } };
    assert.equal(parsed.output.published_at, iso);
    assert.deepEqual(parsed.output.nested.arr, [iso]);
    assert.match(parsed.output.screenshot, /^\[omitted screenshot:/);
  } finally {
    await mcpClient.close();
    await unifiedMcp.close();
    await db.close();
  }
});

test('unified single-port server: versioned DB migrations, persistent .secret_key, static web shell, browser guard & unified MCP tokens', async () => {
  const db = await openTestDb();
  const tmpRoot = await mkdtemp(join(tmpdir(), 'omniweaver-unified-test-'));
  const webDistDir = join(tmpRoot, 'web-dist');
  const filesRoot = join(tmpRoot, 'files');
  const keyFilePath = join(filesRoot, '.secret_key');

  try {
    // 1. Ordered transactional migrations are idempotent and roll back atomically on failure
    const noopRun = await runMigrations(db);
    assert.equal(noopRun.applied.length, 0);
    assert.equal(noopRun.currentVersion, 4);

    const upgRun = await runMigrations(db, [
      {
        version: 5,
        name: 'test_upgrade_column',
        sql: `ALTER TABLE public.mcp_clients ADD COLUMN IF NOT EXISTS note text NOT NULL DEFAULT '';`,
      },
    ]);
    assert.deepEqual(upgRun.applied, [5]);
    assert.equal(upgRun.currentVersion, 5);

    await assert.rejects(() =>
      runMigrations(db, [
        { version: 5, name: 'test_upgrade_column', sql: 'SELECT 1;' },
        { version: 6, name: 'broken_migration', sql: 'ALTER TABLE public.nonexistent_tbl ADD COLUMN bad int;' },
      ]),
    );
    const afterFail = await runMigrations(db, [
      { version: 5, name: 'test_upgrade_column', sql: 'SELECT 1;' },
    ]);
    assert.equal(afterFail.currentVersion, 5);

    // 2. Auto-generated persistent secret key (0600, reused across restarts)
    const generatedKey1 = await resolveOrCreateSecretKey({ keyFilePath });
    assert.match(generatedKey1, /^[a-f0-9]{64}$/);
    const keyStat = await stat(keyFilePath);
    assert.equal(keyStat.mode & 0o777, 0o600);
    const generatedKey2 = await resolveOrCreateSecretKey({ keyFilePath });
    assert.equal(generatedKey2, generatedKey1);

    // 3. Unified server WITHOUT static API_TOKEN serves Web Shell, enforces browser guard, and gates /mcp by token scope
    await mkdir(join(webDistDir, 'assets'), { recursive: true });
    await writeFile(join(webDistDir, 'index.html'), '<!doctype html><title>OmniWeaver Workbench</title>');
    await writeFile(join(webDistDir, 'assets', 'app-123.js'), 'console.log("omni");');

    const box = createSecretBox(generatedKey1);
    const settings = createSettingsStore(db, generatedKey1);
    const mcpStore = createMcpStore(db);
    const vault = createVault(db, box);
    const dbService = createDbService(db);
    const confirmTokens = new ConfirmationTokenStore();
    const audit = createAuditService(db);
    const graph = createGraphService(db);
    const eventBus = createEventBus();
    const files = createFileService({ rootDir: filesRoot, signingSecret: generatedKey1 });
    const records = createRecordService({
      db,
      graph,
      audit,
      eventBus,
      confirmTokens,
      getAppManifest: async () => undefined,
      appExists: async () => false,
    });
    const apps = createAppService({
      db,
      dbService,
      eventBus,
      graph,
      files,
      records,
      audit,
      confirmTokens,
      vault,
      settings,
    });

    const httpServer = createApiServer({
      signingSecret: generatedKey1,
      publicBaseUrl: 'https://omni.example.com',
      webAllowedHosts: 'my-nas.local',
      webDistDir,
      apps,
      records,
      graph,
      files,
      audit,
      dbService,
      eventBus,
      vault,
      settings,
      mcpStore,
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Static shell & SPA history fallback
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.match(await rootRes.text(), /OmniWeaver Workbench/);

      const spaRes = await fetch(`${baseUrl}/settings/mcp`);
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /OmniWeaver Workbench/);

      const assetRes = await fetch(`${baseUrl}/assets/app-123.js`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get('cache-control') ?? '', /immutable/);
      const assetEtag = assetRes.headers.get('etag')!;
      const cachedAsset = await fetch(`${baseUrl}/assets/app-123.js`, {
        headers: { 'if-none-match': assetEtag },
      });
      assert.equal(cachedAsset.status, 304);

      const missingAsset = await fetch(`${baseUrl}/assets/missing.js`);
      assert.equal(missingAsset.status, 404);

      // Browser security guard: blocks missing UI header, cross-site fetch, and mismatched Origin
      const noHeaderApi = await fetch(`${baseUrl}/api/apps`);
      assert.equal(noHeaderApi.status, 401);

      const crossSiteApi = await fetch(`${baseUrl}/api/apps`, {
        headers: { 'x-omniweaver-ui': '1', 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSiteApi.status, 401);

      const badOriginApi = await fetch(`${baseUrl}/api/apps`, {
        headers: { 'x-omniweaver-ui': '1', origin: 'https://evil.example.org' },
      });
      assert.equal(badOriginApi.status, 401);

      const validUiApi = await fetch(`${baseUrl}/api/apps`, {
        headers: { 'x-omniweaver-ui': '1', origin: baseUrl },
      });
      assert.equal(validUiApi.status, 200);

      // Browser UI header MUST NOT bypass /mcp Bearer authentication
      const uiBypassMcp = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'x-omniweaver-ui': '1', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(uiBypassMcp.status, 401);

      // Legacy /api/mcp endpoint is no longer exposed
      const removedApiMcp = await fetch(`${baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(removedApiMcp.status, 401);

      // Create unified MCP client token via Workbench UI API
      const createClientRes = await fetch(`${baseUrl}/api/mcp-clients`, {
        method: 'POST',
        headers: { 'x-omniweaver-ui': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Cursor IDE' }),
      });
      assert.equal(createClientRes.status, 201);
      const tokenPayload = (await createClientRes.json()) as {
        client: { id: string; name: string; tokenPrefix: string };
        token: string;
      };
      assert.match(tokenPayload.token, /^ow_mcp_/);
      assert.equal(tokenPayload.client.name, 'Cursor IDE');

      // Issued token is accepted on unified `/mcp`
      const mcpInitRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenPayload.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0' },
          },
        }),
      });
      assert.equal(mcpInitRes.status, 200);

      // Listing tokens never leaks plaintext token, records `lastUsedAt`, and revoking immediately blocks access
      const listRes = await fetch(`${baseUrl}/api/mcp-clients`, {
        headers: { 'x-omniweaver-ui': '1' },
      });
      const listBody = await listRes.text();
      assert.equal(listBody.includes(tokenPayload.token), false);
      const listJson = JSON.parse(listBody) as {
        items: Array<{ id: string; lastUsedAt: string | null }>;
      };
      assert.ok(listJson.items.find((c) => c.id === tokenPayload.client.id)?.lastUsedAt);

      const revokeRes = await fetch(
        `${baseUrl}/api/mcp-clients/${encodeURIComponent(tokenPayload.client.id)}`,
        {
          method: 'DELETE',
          headers: { 'x-omniweaver-ui': '1' },
        },
      );
      assert.equal(revokeRes.status, 200);

      const afterRevoke = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenPayload.token}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(afterRevoke.status, 401);
    } finally {
      apps.close();
      await eventBus.drain(500);
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  } finally {
    await db.close();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('systematic record reference resolution: containment auto-unlink, multi-source detach, exclusive anti-wildcard cascade, and refFields onDelete', async () => {
  const db = await openTestDb();
  const tmpRoot = await mkdtemp(join(tmpdir(), 'omniweaver-ref-del-'));
  try {
    const secretKey = 'a'.repeat(64);
    const eventBus = createEventBus();
    const box = createSecretBox(secretKey);
    const settings = createSettingsStore(db, secretKey);
    const vault = createVault(db, box);
    const dbService = createDbService(db);
    const confirmTokens = new ConfirmationTokenStore();
    const audit = createAuditService(db);
    const graph = createGraphService(db);
    const telemetry = createTelemetryService({ secretValues: [secretKey] });
    const files = createFileService({ rootDir: join(tmpRoot, 'files'), signingSecret: secretKey });

    const records = createRecordService({
      db,
      graph,
      audit,
      eventBus,
      confirmTokens,
      getAppManifest: async (appId) => {
        const res = await db.query(`SELECT files FROM public.platform_apps WHERE id = $1`, [appId]);
        if (!res.rows[0]) return undefined;
        try {
          return parseManifest((res.rows[0].files ?? {}) as Record<string, string>);
        } catch {
          return undefined;
        }
      },
      appExists: async (appId) => {
        const res = await db.query(`SELECT 1 FROM public.platform_apps WHERE id = $1`, [appId]);
        return Boolean(res.rows[0]);
      },
    });

    const apps = createAppService({
      db,
      dbService,
      eventBus,
      graph,
      files,
      records,
      audit,
      confirmTokens,
      vault,
      settings,
      telemetry,
    });

    const lifecycleEvents: string[] = [];
    eventBus.subscribe('*', (ev) => {
      if (ev.type.endsWith('.record_updated') || ev.type.endsWith('.record_deleted')) {
        lifecycleEvents.push(`${ev.type}:${String((ev.data as Record<string, unknown>)?.recordId ?? '')}`);
      }
    });

    try {
      await apps.create({
        origin: 'builtin',
        protected: true,
        files: {
          'manifest.json': JSON.stringify({
            id: 'ingest',
            name: { en: 'Data Ingestion', 'zh-CN': '数据采集' },
            version: '1.0.0',
            entry: 'index.ts',
            tables: [
              {
                table: 'ingest_sources',
                comment: 'Test sources table',
                columns: [
                  { name: 'source_id', type: 'text', primaryKey: true, comment: 'PK' },
                  { name: 'name', type: 'text', comment: 'Title' },
                ],
              },
            ],
            recordTypes: [
              {
                type: 'source',
                title: { en: 'Data Source', 'zh-CN': '数据采集源' },
                table: 'ingest_sources',
                keyColumn: 'source_id',
                titleColumn: 'name',
                inspectRoute: { route: 'app:ingest:workbench', keyParam: 'sourceId' },
              },
            ],
            actions: [
              {
                name: 'save_source',
                title: 'Save source',
                description: 'Save test source record.',
                inputSchema: {
                  type: 'object',
                  required: ['id', 'name'],
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', description: 'Source ID' },
                    name: { type: 'string', description: 'Source name' },
                    appId: { type: 'string', description: 'Optional topic app ID' },
                  },
                },
              },
            ],
          }),
          'index.ts': `import type { AppContext } from '@omniweaver/sdk';
export async function save_source(ctx: AppContext, input: { id: string; name: string; appId?: string }) {
  return ctx.records.save('source', input.id, {
    row: { source_id: input.id, name: input.name },
    appId: input.appId,
  });
}
`,
        },
      });

      await apps.create({
        origin: 'builtin',
        protected: true,
        files: {
          'manifest.json': JSON.stringify({
            id: 'pipeline',
            name: { en: 'Data Pipelines', 'zh-CN': '数据流水线' },
            version: '1.0.0',
            entry: 'index.ts',
            tables: [
              {
                table: 'pipelines',
                comment: 'Test pipelines table',
                columns: [
                  { name: 'pipeline_id', type: 'text', primaryKey: true, comment: 'PK' },
                  { name: 'name', type: 'text', comment: 'Title' },
                  { name: 'subscription_json', type: 'jsonb', default: "'{}'::jsonb", comment: 'Filter' },
                  { name: 'fallback_source_id', type: 'text', nullable: true, comment: 'Optional fallback source' },
                ],
              },
            ],
            recordTypes: [
              {
                type: 'pipeline',
                title: { en: 'Data Pipeline', 'zh-CN': '数据工作流' },
                table: 'pipelines',
                keyColumn: 'pipeline_id',
                titleColumn: 'name',
                subscriptionColumn: 'subscription_json',
                refFields: [
                  { field: 'fallback_source_id', target: 'ingest:source', onDelete: 'set_null' },
                ],
                inspectRoute: { route: 'app:pipeline:workbench', keyParam: 'pipelineId' },
              },
            ],
            actions: [
              {
                name: 'save_flow',
                title: 'Save flow',
                description: 'Save test pipeline record.',
                inputSchema: {
                  type: 'object',
                  required: ['id', 'name', 'subscription'],
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', description: 'Pipeline ID' },
                    name: { type: 'string', description: 'Pipeline name' },
                    subscription: { type: 'object', description: 'Event filter' },
                    fallbackSourceId: { type: 'string', description: 'Optional nullable fallback source' },
                  },
                },
              },
            ],
          }),
          'index.ts': `import type { AppContext, Json } from '@omniweaver/sdk';
export async function save_flow(ctx: AppContext, input: { id: string; name: string; subscription: Record<string, Json>; fallbackSourceId?: string }) {
  return ctx.records.save('pipeline', input.id, {
    row: {
      pipeline_id: input.id,
      name: input.name,
      subscription_json: input.subscription,
      fallback_source_id: input.fallbackSourceId ?? null,
    },
  });
}
`,
        },
      });

      await apps.create({ id: 'topic_stock_intel', name: '股票情报' });

      await apps.callAction('ingest.save_source', {
        id: 'feishu_9',
        name: '飞书 · 六合一9群',
        appId: 'topic_stock_intel',
      });
      await apps.callAction('ingest.save_source', {
        id: 'feishu_8',
        name: '飞书 · 六合一8群',
        appId: 'topic_stock_intel',
      });

      // Flow 1: Multi-source subscription (2 sources) + nullable refField pointing to feishu_9
      await apps.callAction('pipeline.save_flow', {
        id: 'stock_realtime',
        name: '股票信息实时流',
        subscription: {
          type: 'ingest.item.ready',
          record: ['ingest:source:feishu_9', 'ingest:source:feishu_8'],
        },
        fallbackSourceId: 'feishu_9',
      });

      // Flow 2: Exclusive single-source subscription (solely feishu_9)
      await apps.callAction('pipeline.save_flow', {
        id: 'feishu_9_only_archive',
        name: '九群专属归档流',
        subscription: {
          type: 'ingest.item.ready',
          record: ['ingest:source:feishu_9'],
        },
      });

      const preview = await records.previewDelete('ingest:source:feishu_9', { locale: 'zh-CN' });
      assert.equal(preview.canDelete, true);
      assert.ok(preview.confirmToken);

      // Stateless token survives across a restarted ConfirmationTokenStore instance with the same key
      const restartedStore = new ConfirmationTokenStore();
      assert.equal(
        restartedStore.issue('record:ingest:source:feishu_9', {
          recordId: 'ingest:source:feishu_9',
          revision: preview.record.revision,
          hardBlockersCount: 0,
          resolvablePlans: [
            { recordId: 'pipeline:pipeline:feishu_9_only_archive', revision: 1, resolution: 'cascade' },
            { recordId: 'pipeline:pipeline:stock_realtime', revision: 1, resolution: 'detach' },
          ],
        }),
        preview.confirmToken,
      );
      assert.equal(preview.blockers.length, 0);
      assert.deepEqual(preview.containedInApps, [{ appId: 'topic_stock_intel', title: '股票情报' }]);
      assert.equal(preview.references.length, 2);

      const multiRef = preview.references.find((r) => r.fromId === 'pipeline:pipeline:stock_realtime')!;
      assert.equal(multiRef.title, '股票信息实时流');
      assert.equal(multiRef.recordTypeTitle, '数据工作流');
      assert.equal(multiRef.resolution, 'detach');
      assert.equal(multiRef.defaultChecked, true);
      assert.deepEqual(multiRef.inspectNavigate, {
        route: 'app:pipeline:workbench',
        params: { pipelineId: 'stock_realtime' },
      });

      const soloRef = preview.references.find((r) => r.fromId === 'pipeline:pipeline:feishu_9_only_archive')!;
      assert.equal(soloRef.title, '九群专属归档流');
      assert.equal(soloRef.reasonKind, 'subscription_exclusive');
      assert.equal(soloRef.resolution, 'cascade');
      assert.equal(soloRef.defaultChecked, false);

      // Anti-wildcard guard: attempting to detach an exclusive subscriber instead of cascading is rejected
      await assert.rejects(
        () =>
          records.delete('ingest:source:feishu_9', {
            confirmToken: preview.confirmToken!,
            detachRecordIds: ['pipeline:pipeline:stock_realtime', 'pipeline:pipeline:feishu_9_only_archive'],
          }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_DETACH_TARGET',
      );

      // Re-issue preview token (previous one-time token was consumed above) and execute atomic detach + cascade + delete
      const preview2 = await records.previewDelete('ingest:source:feishu_9', { locale: 'zh-CN' });
      assert.ok(preview2.confirmToken);

      const delResult = await records.delete('ingest:source:feishu_9', {
        confirmToken: preview2.confirmToken!,
        detachRecordIds: ['pipeline:pipeline:stock_realtime'],
        cascadeDeleteRecordIds: ['pipeline:pipeline:feishu_9_only_archive'],
        actor: 'ui',
      });
      assert.equal(delResult.deleted, true);
      assert.deepEqual(delResult.detachedRecordIds, ['pipeline:pipeline:stock_realtime']);
      assert.deepEqual(delResult.cascadedRecordIds, ['pipeline:pipeline:feishu_9_only_archive']);

      assert.equal(await records.exists('ingest:source:feishu_9'), false);
      assert.equal(await records.exists('pipeline:pipeline:feishu_9_only_archive'), false);
      assert.equal(await records.exists('ingest:source:feishu_8'), true);

      const updatedRealtime = await records.get('pipeline:pipeline:stock_realtime');
      assert.equal(updatedRealtime.meta.revision, 2);
      assert.equal(updatedRealtime.snapshot.row.fallback_source_id, null);
      assert.deepEqual(updatedRealtime.snapshot.row.subscription_json, {
        type: 'ingest.item.ready',
        record: ['ingest:source:feishu_8'],
      });

      await eventBus.drain(500);
      assert.ok(lifecycleEvents.includes('pipeline.record_updated:pipeline:pipeline:stock_realtime'));
      assert.ok(lifecycleEvents.includes('pipeline.record_deleted:pipeline:pipeline:feishu_9_only_archive'));
      assert.ok(lifecycleEvents.includes('ingest.record_deleted:ingest:source:feishu_9'));
    } finally {
      apps.close();
      await eventBus.drain(500);
    }
  } finally {
    await db.close();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('package codec, .zip round-trip & zip-slip defense, and deterministic zero-privacy risk scanner', () => {
  const sampleBundle: AppPackageBundle = {
    appId: 'topic_sample',
    version: '1.0.0',
    files: {
      'manifest.json': JSON.stringify({
        id: 'topic_sample',
        name: 'Sample Topic',
        version: '1.0.0',
        description: 'Sample packaged topic app',
      }),
    },
    records: [
      {
        recordId: 'ingest:source:hn_rss',
        hostApp: 'ingest',
        recordType: 'source',
        recordKey: 'hn_rss',
        row: {
          source_id: 'hn_rss',
          name: 'HN RSS',
          url: 'https://news.ycombinator.com/rss',
          code: 'export async function collect() { return []; }',
        },
        children: {},
      },
      {
        recordId: 'pages:page:sample_home',
        hostApp: 'pages',
        recordType: 'page',
        recordKey: 'sample_home',
        row: {
          page_id: 'sample_home',
          app_id: 'topic_sample',
          title: 'Home',
          html: '<!doctype html><html><body><h1>Hello</h1></body></html>',
        },
        children: {},
      },
    ],
  };

  const tree = expandBundleToFileTree(sampleBundle);
  assert.ok('records/ingest/source/hn_rss.json' in tree);
  assert.ok('records/ingest/source/hn_rss.code.ts' in tree);
  assert.ok('records/pages/page/sample_home.html.html' in tree);

  const zipBytes = encodeZipArchive(tree);
  const decodedTree = decodeZipArchive(zipBytes);
  const roundTripped = parseFileTreeToBundle(decodedTree);
  assert.equal(roundTripped.appId, 'topic_sample');
  assert.equal(roundTripped.records.length, 2);
  assert.equal(
    roundTripped.records.find((r) => r.recordKey === 'hn_rss')?.row.code,
    'export async function collect() { return []; }',
  );
  assert.equal(
    roundTripped.records.find((r) => r.recordKey === 'sample_home')?.row.html,
    '<!doctype html><html><body><h1>Hello</h1></body></html>',
  );

  // Reject path traversal in both encoder and raw tampered .zip decoder (Zip-Slip defense)
  assert.throws(
    () => encodeZipArchive({ '../escape.ts': 'export const x = 1;' }),
    (err: unknown) => (err as { code?: string }).code === 'PACKAGE_PATH_TRAVERSAL',
  );
  const tamperedZip = Buffer.from(encodeZipArchive({ 'manifest.json': '{}' }));
  const targetBytes = Buffer.from('manifest.json', 'utf8');
  const evilBytes = Buffer.from('../manifest.j', 'utf8');
  let idx = tamperedZip.indexOf(targetBytes);
  while (idx >= 0) {
    evilBytes.copy(tamperedZip, idx);
    idx = tamperedZip.indexOf(targetBytes, idx + 1);
  }
  assert.throws(
    () => decodeZipArchive(tamperedZip),
    (err: unknown) => (err as { code?: string }).code === 'PACKAGE_PATH_TRAVERSAL',
  );

  // Clean bundle passes risk scan with 0 findings
  const cleanScan = scanBundleRisks(sampleBundle);
  assert.equal(cleanScan.findings.length, 0);
  assert.deepEqual(cleanScan.inventory.externalUrls, [
    { location: 'records/ingest/source/hn_rss.json', url: 'https://news.ycombinator.com/rss' },
  ]);

  // Dirty bundle with hardcoded API key, personal host path, LAN IP, and inline URL token is caught
  const dirtyBundle: AppPackageBundle = {
    ...sampleBundle,
    files: {
      ...sampleBundle.files,
      'index.ts': `
        const leak = "sk-proj-1234567890abcdefghijklmnop";
        const localFile = "/Users/alice/Documents/private.csv";
        const lanApi = "http://192.168.1.88:9000/feed?api_key=supersecret999999";
        export { leak, localFile, lanApi };
      `,
    },
  };
  const dirtyScan = scanBundleRisks(dirtyBundle);
  const codes = new Set(dirtyScan.findings.map((f) => f.code));
  assert.ok(codes.has('HARDCODED_API_KEY'));
  assert.ok(codes.has('HOST_PERSONAL_PATH'));
  assert.ok(codes.has('PRIVATE_NETWORK_ADDRESS'));
  assert.ok(codes.has('URL_INLINE_CREDENTIAL'));
});

test('cold-start system registry seeding, packaging/import .zip, datasets table sync, 3-way upgrade merge, 1-click rollback & GitHub PR publishing', async () => {
  const { createServer } = await import('node:http');

  // 1. Verify cold-start seeding of all 14 official preinstalled apps from registry/apps/
  const coldDb = await openTestDb();
  const coldTmp = await mkdtemp(join(tmpdir(), 'omniweaver-cold-seed-'));
  try {
    const eventBus = createEventBus();
    const dbService = createDbService(coldDb);
    const audit = createAuditService(coldDb);
    const graph = createGraphService(coldDb);
    const confirmTokens = new ConfirmationTokenStore('cold-seed-key');
    const box = createSecretBox('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const settings = createSettingsStore(coldDb, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const vault = createVault(coldDb, box);
    const files = createFileService({ rootDir: coldTmp, signingSecret: 'cold-seed-key' });
    const records = createRecordService({
      db: coldDb,
      graph,
      audit,
      eventBus,
      confirmTokens,
      getAppManifest: async (appId) => {
        const r = await coldDb.query('SELECT files FROM public.platform_apps WHERE id = $1', [appId]);
        return r.rows[0] ? parseManifest(r.rows[0].files as Record<string, string>) : undefined;
      },
      appExists: async (appId) =>
        Boolean((await coldDb.query('SELECT 1 FROM public.platform_apps WHERE id = $1', [appId])).rows[0]),
    });
    const apps = createAppService({
      db: coldDb,
      dbService,
      eventBus,
      graph,
      files,
      records,
      audit,
      confirmTokens,
      vault,
      settings,
    });

    try {
      const seeded = await apps.bootstrapPreinstalledRegistry();
      assert.equal(seeded.installed.length, 14);
      assert.equal(seeded.upgraded.length, 0);

      // Every pre-installed package is an equal peer (protected: false); ONLY workspace has protected: true
      const listedApps = await apps.list({});
      for (const a of listedApps.items) {
        if (a.id === 'workspace') {
          assert.equal(a.protected, true);
        } else {
          assert.equal(a.protected, false, `Expected ${a.id} to have protected: false`);
          assert.equal(a.preinstalled, true, `Expected ${a.id} to have preinstalled: true`);
        }
      }

      // Verify clean pre-installed record boundaries:
      // - accounts: 0 site connectors
      // - search: 12 bundled search providers (with chrome on google/duckduckgo/bing)
      // - ingest: ONLY rss_articles + web_search (0 web_articles)
      const accountSites = await records.list({ hostApp: 'accounts', recordType: 'site' });
      assert.equal(accountSites.length, 0);

      const loadedSearchProvs = (await apps.callAction('search.providers_get', {})).output as {
        items: Array<{ providerId: string; enabled: boolean; browserProvider: string | null }>;
      };
      assert.equal(loadedSearchProvs.items.length, 12);
      assert.equal(loadedSearchProvs.items.find((p) => p.providerId === 'google')?.browserProvider, 'chrome');
      assert.equal(loadedSearchProvs.items.find((p) => p.providerId === 'duckduckgo')?.browserProvider, 'chrome');
      assert.equal(loadedSearchProvs.items.find((p) => p.providerId === 'bing')?.browserProvider, 'chrome');

      const ingestAdapters = await records.list({ hostApp: 'ingest', recordType: 'adapter' });
      assert.deepEqual(
        ingestAdapters.map((r) => r.recordKey).sort(),
        ['rss_articles', 'web_search'],
      );
      assert.equal(await records.exists('ingest:adapter:web_articles'), false);

      // Verify single-tier uninstall & NO force-reinstall on reboot:
      // Uninstalling a pre-installed app (`pages`) succeeds, rebooting does NOT force-reinstall it, and re-installing from registry restores it!
      const pagesUninstPrev = await apps.previewUninstall('pages');
      assert.equal(pagesUninstPrev.canUninstall, true);
      await apps.uninstall('pages', { confirmToken: pagesUninstPrev.confirmToken! });

      // Second bootstrap call (simulating server restart) MUST NOT force-reinstall `pages`
      const secondSeed = await apps.bootstrapPreinstalledRegistry();
      assert.equal(secondSeed.installed.length, 0);
      assert.equal(secondSeed.upgraded.length, 0);
      await assert.rejects(() => apps.get('pages'));

      // Re-install `pages` from registry/apps/pages just like any marketplace package
      const pagesBundle = await readBundleFromDir(join(process.cwd(), 'registry', 'apps', 'pages'));
      assert.equal(scanBundleRisks(pagesBundle).findings.length, 0);
      await apps.commitPackageInstall({
        bundle: pagesBundle,
        origin: 'store',
        actor: 'test',
      });
      const restoredPages = await apps.get('pages');
      assert.equal(restoredPages.protected, false);

      // Agent registers both `packages` and `search` channels via agent.channel extensions
      const channelsOut = (await apps.callAction('agent.list_channels', {})).output as {
        channels: Array<{ id: string }>;
      };
      assert.ok(channelsOut.channels.some((c) => c.id === 'packages'));
      assert.ok(channelsOut.channels.some((c) => c.id === 'search'));

      // Verify agent v3.0.0 orthogonal model kind vs slot bindings + per-consumer route override & reset
      const modelA = (await apps.callAction('agent.save_model', {
        profileId: 'chat_a',
        name: 'Chat A',
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        modelId: 'deepseek-chat',
        kind: 'chat',
        assignSlot: 'smart',
        endpointContextTokens: 131072,
        endpointMaxOutputTokens: 8192,
      })).output as { profileId: string; kind: string; assignedSlot: string };
      assert.equal(modelA.kind, 'chat');
      assert.equal(modelA.assignedSlot, 'smart');

      const modelB = (await apps.callAction('agent.save_model', {
        profileId: 'chat_b',
        name: 'Chat B',
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        modelId: 'deepseek-reasoner',
        kind: 'chat',
        assignSlot: 'fast',
      })).output as { profileId: string; assignedSlot: string };
      assert.equal(modelB.assignedSlot, 'fast');

      // Switching Smart to chat_b MUST NOT break Fast's explicit binding to chat_b!
      await apps.callAction('agent.select_slot', { slot: 'smart', profileId: 'chat_b' });
      const slotsAfterSwitch = (await apps.callAction('agent.list_models', {})).output as {
        activeSlots: {
          smart: { profileId: string };
          fast: { profileId: string; followsSmart: boolean };
        };
      };
      assert.equal(slotsAfterSwitch.activeSlots.smart.profileId, 'chat_b');
      assert.equal(slotsAfterSwitch.activeSlots.fast.profileId, 'chat_b');
      assert.equal(slotsAfterSwitch.activeSlots.fast.followsSmart, false);

      // Endpoint-persisted window parameters resolve at P2 immediately (<10ms, zero network blocking)
      const winA = (await apps.callAction('agent.model_info', { profileId: 'chat_a' })).output as {
        contextTokens: number;
        maxOutputTokens: number;
        windowSource: string;
      };
      assert.equal(winA.windowSource, 'endpoint');
      assert.equal(winA.contextTokens, 131072);
      assert.equal(winA.maxOutputTokens, 8192);

      // Per-consumer route override & 1-click reset_routes
      await apps.callAction('agent.save_route', { consumerKey: 'op_enrich', value: 'profile:chat_a' });
      const routesWithCustom = (await apps.callAction('agent.list_routes', {})).output as {
        customCount: number;
      };
      assert.equal(routesWithCustom.customCount, 1);
      const afterResetRoutes = (await apps.callAction('agent.reset_routes', {})).output as {
        customCount: number;
      };
      assert.equal(afterResetRoutes.customCount, 0);

      // 2. Author a self-contained topic app v1.0.0 with dataset + ingest source (having local auth_connection_id) + pipeline
      await apps.create(
        {
          mode: 'save',
          files: {
            'manifest.json': JSON.stringify({
              id: 'topic_alpha',
              name: { en: 'Alpha Intel', 'zh-CN': 'Alpha 情报' },
              version: '1.0.0',
              description: 'Self-contained topic package test',
              maintainers: ['octodev'],
            }),
          },
        },
        'mcp',
      );

      await apps.callAction('datasets.create', {
        datasetKey: 'alpha_signals',
        name: 'Alpha Signals',
        description: 'Structured signal rows for topic_alpha',
        appId: 'topic_alpha',
        primaryKey: ['id'],
        columns: [
          { name: 'id', type: 'text', nullable: false, comment: 'Signal primary key' },
          { name: 'title', type: 'text', nullable: false, comment: 'Signal headline' },
        ],
      });

      await records.save('ingest', 'source', 'alpha_rss', {
        appId: 'topic_alpha',
        row: {
          source_id: 'alpha_rss',
          name: 'Alpha Feed',
          description: 'Primary RSS feed',
          type: 'custom',
          content_kind: 'document',
          adapter_id: null,
          url: 'https://example.com/alpha.xml',
          config_json: { limit: 10 },
          enabled: true,
          interval_seconds: 1800,
          adaptive_interval: true,
          schedule_group: null,
          use_proxy: false,
          browser_provider: null,
          allow_anonymous: false,
          auth_mode: 'pinned',
          auth_site_key: null,
          auth_connection_id: 'conn_author_private_99',
          retention_days: null,
          code: 'export async function collect() { return [{ externalId: "1", title: "v1" }]; }',
        },
        children: {},
      });

      await records.save('pipeline', 'pipeline', 'alpha_pipe', {
        appId: 'topic_alpha',
        row: {
          pipeline_id: 'alpha_pipe',
          name: 'Alpha Pipeline',
          description: 'Processes Alpha signals',
          enabled: true,
          concurrency: 8,
          buffer_size: 256,
          subscription_json: {
            type: 'ingest.item.ready',
            record: ['ingest:source:alpha_rss'],
          },
        },
        children: {
          pipeline_nodes: [
            {
              node_id: 'alpha_pipe:step_clean',
              pipeline_id: 'alpha_pipe',
              node_key: 'step_clean',
              step_order: 10,
              name: 'Clean Item',
              code: 'export default async function run(_ctx, item) { return item; }',
              config_json: {},
              concurrency_key: 'none',
              concurrency_limit: 8,
              on_conflict: 'queue',
            },
          ],
        },
      });

      // Inspect & export .zip via Packaging engine — verify declarative redactColumns stripped auth_connection_id
      const inspected = await apps.inspectPackage({ appId: 'topic_alpha' });
      assert.equal(inspected.ok, true);
      const exportedSrc = inspected.bundle.records.find((r) => r.recordId === 'ingest:source:alpha_rss')!;
      assert.equal(exportedSrc.row.auth_connection_id, null);

      const exported = await apps.exportPackageZip({
        appId: 'topic_alpha',
        auditSummary: 'Verified zero personal credentials, host paths, or private URLs.',
      });
      const downloaded = apps.consumeExportedZip(exported.downloadToken);
      assert.ok(downloaded);
      assert.equal(downloaded.filename, 'topic_alpha-1.0.0.zip');

      // Verify agent.invoke enforces SkillGate BEFORE agent.read_skill and succeeds AFTER agent.read_skill
      await assert.rejects(
        () =>
          apps.callAction('agent.invoke', {
            actionId: 'platform.package_export',
            input: { appId: 'topic_alpha', auditSummary: 'Audit OK' },
          }),
        /package-review/,
      );
      await apps.callAction('agent.read_skill', { appId: 'platform', skillId: 'package-review' });
      const agentExportRes = (await apps.callAction('agent.invoke', {
        actionId: 'platform.package_export',
        input: { appId: 'topic_alpha', auditSummary: 'Audited via agent SkillGate.' },
      })).output as { result: { filename: string } };
      assert.equal(agentExportRes.result.filename, 'topic_alpha-1.0.0.zip');

      // Verify pure-online marketplace behavior: 404 throws REGISTRY_NOT_PUBLISHED (zero silent local fallback!), 200 serves catalog
      let serveOnlineCatalog = false;
      const mockRegServer = createServer((req, res) => {
        if (!serveOnlineCatalog) {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
        if (req.url === '/index.json') {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              generatedAt: new Date().toISOString(),
              repo: 'lialun/OmniWeaver',
              branch: 'main',
              items: [
                {
                  id: 'topic_alpha',
                  preinstalled: false,
                  name: { en: 'Alpha Intel', 'zh-CN': 'Alpha 情报' },
                  description: 'Online marketplace update',
                  version: '1.1.0',
                  library: false,
                  dependencies: ['datasets', 'ingest', 'pipeline'],
                  tablesCount: 0,
                  skillsCount: 0,
                  actionsCount: 0,
                  recordsCount: 3,
                  files: [],
                },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end('Not Found');
      });
      await new Promise<void>((r) => mockRegServer.listen(0, '127.0.0.1', () => r()));
      const regPort = (mockRegServer.address() as { port: number }).port;
      try {
        await settings.set('registry_base_url', `http://127.0.0.1:${regPort}`);
        await assert.rejects(
          () => apps.listRegistry(),
          (err: unknown) => (err as { code?: string }).code === 'REGISTRY_NOT_PUBLISHED',
        );
        serveOnlineCatalog = true;
        const onlineCatalog = await apps.listRegistry();
        assert.equal(onlineCatalog.updatesCount, 1);
        assert.equal(onlineCatalog.items[0]!.id, 'topic_alpha');
        assert.equal(onlineCatalog.items[0]!.status, 'update_available');
      } finally {
        await settings.set('registry_base_url', '');
        await new Promise<void>((r) => mockRegServer.close(() => r()));
      }

      // 3. Test Publishing MCP engine against a mock GitHub Git Trees REST API server
      const ghRequests: Array<{ method: string; url: string; body: unknown }> = [];
      const mockGhServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : null;
        ghRequests.push({ method: req.method || 'GET', url: req.url || '', body });

        res.setHeader('content-type', 'application/json');
        if (req.url === '/user') {
          res.end(JSON.stringify({ login: 'octodev' }));
          return;
        }
        if (req.url === '/repos/lialun/OmniWeaver/contents/registry/apps/topic_alpha/manifest.json?ref=main') {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        if (req.url === '/repos/lialun/OmniWeaver/forks' && req.method === 'POST') {
          res.statusCode = 202;
          res.end(JSON.stringify({ full_name: 'octodev/OmniWeaver', name: 'OmniWeaver', owner: { login: 'octodev' } }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver') {
          res.end(JSON.stringify({ full_name: 'octodev/OmniWeaver', name: 'OmniWeaver', owner: { login: 'octodev' } }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver/git/ref/heads/main') {
          res.end(JSON.stringify({ object: { sha: 'base_commit_sha_111' } }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver/git/refs/heads/main' && req.method === 'PATCH') {
          res.end(JSON.stringify({ ref: 'refs/heads/main' }));
          return;
        }
        if (req.url === '/repos/lialun/OmniWeaver/git/ref/heads/main') {
          res.end(JSON.stringify({ object: { sha: 'base_commit_sha_111' } }));
          return;
        }
        if (req.url === '/repos/lialun/OmniWeaver/git/commits/base_commit_sha_111') {
          res.end(JSON.stringify({ tree: { sha: 'base_tree_sha_222' } }));
          return;
        }
        if (req.url === '/repos/lialun/OmniWeaver/git/trees/base_tree_sha_222?recursive=1') {
          res.end(JSON.stringify({ tree: [] }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver/git/blobs' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ sha: `blob_${ghRequests.length}` }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver/git/trees' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ sha: 'new_tree_sha_333' }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver/git/commits' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ sha: 'new_commit_sha_444' }));
          return;
        }
        if (req.url?.startsWith('/repos/octodev/OmniWeaver/git/ref/heads/publish/')) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        if (req.url === '/repos/octodev/OmniWeaver/git/refs' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ ref: 'refs/heads/publish/topic_alpha-v1.0.0' }));
          return;
        }
        if (req.url?.startsWith('/repos/lialun/OmniWeaver/pulls?')) {
          res.end(JSON.stringify([]));
          return;
        }
        if (req.url === '/repos/lialun/OmniWeaver/pulls' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ number: 42, html_url: 'https://github.com/lialun/OmniWeaver/pull/42' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ message: `Unhandled ${req.method} ${req.url}` }));
      });
      await new Promise<void>((r) => mockGhServer.listen(0, '127.0.0.1', () => r()));
      const ghPort = (mockGhServer.address() as { port: number }).port;
      try {
        await vault.set('github:publish_token', 'ghp_mock_token_123456');
        const pubRes = await apps.publishPackageToGitHub({
          appId: 'topic_alpha',
          changelog: 'Initial open-source release of Alpha Intel',
          auditSummary: 'Passed 6-point security-review and zero-privacy audit.',
          githubApiBaseUrl: `http://127.0.0.1:${ghPort}`,
        });
        assert.equal(pubRes.prNumber, 42);
        assert.equal(pubRes.authorLogin, 'octodev');
        const treeReq = ghRequests.find((r) => r.url === '/repos/octodev/OmniWeaver/git/trees')!;
        const treeEntries = (treeReq.body as { base_tree: string; tree: Array<{ path: string }> }).tree;
        assert.equal((treeReq.body as { base_tree: string }).base_tree, 'base_tree_sha_222');
        assert.ok(treeEntries.every((e) => e.path.startsWith('registry/apps/topic_alpha/')));
        assert.ok(treeEntries.every((e) => !e.path.endsWith('.zip')));
      } finally {
        await new Promise<void>((r) => mockGhServer.close(() => r()));
      }

      // 4. Import v1.0.0 .zip onto a SECOND clean instance, customize locally, 3-way upgrade to v1.1.0, and rollback!
      const destDb = await openTestDb();
      const destTmp = await mkdtemp(join(tmpdir(), 'omniweaver-dest-inst-'));
      try {
        const destBus = createEventBus();
        const destDbSvc = createDbService(destDb);
        const destAudit = createAuditService(destDb);
        const destGraph = createGraphService(destDb);
        const destTokens = new ConfirmationTokenStore('dest-key');
        const destFiles = createFileService({ rootDir: destTmp, signingSecret: 'dest-key' });
        const destRecords = createRecordService({
          db: destDb,
          graph: destGraph,
          audit: destAudit,
          eventBus: destBus,
          confirmTokens: destTokens,
          getAppManifest: async (appId) => {
            const r = await destDb.query('SELECT files FROM public.platform_apps WHERE id = $1', [appId]);
            return r.rows[0] ? parseManifest(r.rows[0].files as Record<string, string>) : undefined;
          },
          appExists: async (appId) =>
            Boolean((await destDb.query('SELECT 1 FROM public.platform_apps WHERE id = $1', [appId])).rows[0]),
        });
        const destApps = createAppService({
          db: destDb,
          dbService: destDbSvc,
          eventBus: destBus,
          graph: destGraph,
          files: destFiles,
          records: destRecords,
          audit: destAudit,
          confirmTokens: destTokens,
        });

        try {
          await destApps.bootstrapPreinstalledRegistry();

          // Stage & fast-commit v1.0.0 .zip
          const stagedV1 = destApps.stagePackageZip(downloaded.zip, downloaded.filename);
          const planV1 = await destApps.planPackageInstall({ stagedPackageId: stagedV1.stagedPackageId });
          assert.equal(planV1.canFastCommit, true);
          assert.equal(planV1.mode, 'install');
          const commitV1 = await destApps.commitPackageInstall({ stagedPackageId: stagedV1.stagedPackageId });
          assert.equal(commitV1.version, '1.0.0');
          assert.equal(commitV1.canRollback, false);

          // Verify physical dataset table `app_data.ds_alpha_signals` was created and accepts real business data rows!
          await destApps.callAction('datasets.upsert', {
            datasetKey: 'alpha_signals',
            rows: [{ id: 'sig_row_1', title: 'Persisted user business data' }],
          });

          // Simulate destination user local customizations:
          // (a) User binds their own local `auth_connection_id` and tweaks `interval_seconds` on `alpha_rss`
          const curSrc = await destRecords.get('ingest:source:alpha_rss');
          await destRecords.save('ingest', 'source', 'alpha_rss', {
            appId: 'topic_alpha',
            row: {
              ...curSrc.snapshot.row,
              auth_connection_id: 'conn_dest_user_777',
              interval_seconds: 900,
            },
            children: {},
          });

          // (b) User adds their own extra data source `user_custom_src` to `alpha_pipe`'s subscription list AND adds a custom child step!
          await destRecords.save('ingest', 'source', 'user_custom_src', {
            appId: 'workspace',
            row: {
              source_id: 'user_custom_src',
              name: 'User Extra Source',
              description: '',
              type: 'rss',
              content_kind: 'document',
              adapter_id: null,
              url: 'https://example.com/user.xml',
              config_json: {},
              enabled: true,
              interval_seconds: 3600,
              adaptive_interval: true,
              schedule_group: null,
              use_proxy: false,
              browser_provider: null,
              allow_anonymous: true,
              auth_mode: 'anonymous',
              auth_site_key: null,
              auth_connection_id: null,
              retention_days: null,
              code: '',
            },
            children: {},
          });

          const curPipe = await destRecords.get('pipeline:pipeline:alpha_pipe');
          await destRecords.save('pipeline', 'pipeline', 'alpha_pipe', {
            appId: 'topic_alpha',
            row: {
              ...curPipe.snapshot.row,
              subscription_json: {
                type: 'ingest.item.ready',
                record: ['ingest:source:alpha_rss', 'ingest:source:user_custom_src'],
              },
            },
            children: {
              pipeline_nodes: [
                ...(curPipe.snapshot.children.pipeline_nodes ?? []),
                {
                  node_id: 'alpha_pipe:step_user_notify',
                  pipeline_id: 'alpha_pipe',
                  node_key: 'step_user_notify',
                  step_order: 20,
                  name: 'User Custom Notify',
                  code: 'export default async function run(_ctx, item) { return item; }',
                  config_json: {},
                  concurrency_key: 'none',
                  concurrency_limit: 4,
                  on_conflict: 'queue',
                },
              ],
            },
          });

          // Build upstream v1.1.0 bundle:
          // - Evolves `alpha_signals` dataset with a new nullable `score` column
          // - Updates `alpha_rss` collection `code` (disjoint from user's `interval_seconds` & `auth_connection_id`!)
          // - Adds a new upstream source `alpha_news` and subscribes `alpha_pipe` to `['ingest:source:alpha_rss', 'ingest:source:alpha_news']`
          const v11Bundle: AppPackageBundle = {
            appId: 'topic_alpha',
            version: '1.1.0',
            files: {
              'manifest.json': JSON.stringify({
                id: 'topic_alpha',
                name: { en: 'Alpha Intel', 'zh-CN': 'Alpha 情报' },
                version: '1.1.0',
                description: 'Self-contained topic package test v1.1',
                maintainers: ['octodev'],
              }),
            },
            records: [
              {
                ...inspected.bundle.records.find((r) => r.recordId === 'datasets:dataset:alpha_signals')!,
                row: {
                  ...inspected.bundle.records.find((r) => r.recordId === 'datasets:dataset:alpha_signals')!.row,
                  columns_json: [
                    { name: 'id', type: 'text', nullable: false, comment: 'Signal primary key' },
                    { name: 'title', type: 'text', nullable: false, comment: 'Signal headline' },
                    { name: 'score', type: 'integer', nullable: true, comment: 'Upstream v1.1 signal score' },
                  ],
                },
              },
              {
                ...exportedSrc,
                row: {
                  ...exportedSrc.row,
                  code: 'export async function collect() { return [{ externalId: "1", title: "v1.1_parser" }]; }',
                },
              },
              {
                ...exportedSrc,
                recordId: 'ingest:source:alpha_news',
                recordKey: 'alpha_news',
                row: {
                  ...exportedSrc.row,
                  source_id: 'alpha_news',
                  name: 'Alpha News v1.1',
                  allow_anonymous: true,
                  auth_mode: 'anonymous',
                },
              },
              {
                ...inspected.bundle.records.find((r) => r.recordId === 'pipeline:pipeline:alpha_pipe')!,
                row: {
                  ...inspected.bundle.records.find((r) => r.recordId === 'pipeline:pipeline:alpha_pipe')!.row,
                  subscription_json: {
                    type: 'ingest.item.ready',
                    record: ['ingest:source:alpha_rss', 'ingest:source:alpha_news'],
                  },
                },
              },
            ],
          };

          const planV11 = await destApps.planPackageInstall({ bundle: v11Bundle });
          assert.equal(planV11.mode, 'upgrade');
          assert.equal(planV11.overlappingFiles.length, 0);
          assert.equal(planV11.overlappingRecords.length, 0);
          assert.equal(planV11.canFastCommit, true);

          const commitV11 = await destApps.commitPackageInstall({ bundle: v11Bundle });
          assert.equal(commitV11.version, '1.1.0');
          assert.equal(commitV11.previousVersion, '1.0.0');
          assert.equal(commitV11.canRollback, true);

          // Verify 3-way merge preserved user's local auth binding, interval_seconds, extra subscription source, AND extra child node!
          const mergedSrc = await destRecords.get('ingest:source:alpha_rss');
          assert.equal(mergedSrc.snapshot.row.auth_connection_id, 'conn_dest_user_777');
          assert.equal(mergedSrc.snapshot.row.interval_seconds, 900);
          assert.match(String(mergedSrc.snapshot.row.code), /v1\.1_parser/);

          const mergedPipe = await destRecords.get('pipeline:pipeline:alpha_pipe');
          const subRecs = (mergedPipe.snapshot.row.subscription_json as { record: string[] }).record;
          assert.deepEqual(
            [...subRecs].sort(),
            ['ingest:source:alpha_news', 'ingest:source:alpha_rss', 'ingest:source:user_custom_src'],
          );
          assert.equal((mergedPipe.snapshot.children.pipeline_nodes ?? []).length, 2);

          // Verify evolved `score` column exists on `ds_alpha_signals` AND existing row `sig_row_1` survived!
          await destApps.callAction('datasets.upsert', {
            datasetKey: 'alpha_signals',
            rows: [{ id: 'sig_row_2', title: 'Scored signal', score: 95 }],
          });

          // Verify true overlap detection (`canFastCommit === false`) when both local user and upstream v1.2.0 edit the same `code` field
          await destRecords.save('ingest', 'source', 'alpha_rss', {
            appId: 'topic_alpha',
            row: {
              ...mergedSrc.snapshot.row,
              code: 'export async function collect() { return [{ externalId: "local_custom", title: "user_script" }]; }',
            },
            children: {},
          });

          const v12Bundle: AppPackageBundle = {
            ...v11Bundle,
            version: '1.2.0',
            files: {
              'manifest.json': JSON.stringify({
                id: 'topic_alpha',
                name: { en: 'Alpha Intel', 'zh-CN': 'Alpha 情报' },
                version: '1.2.0',
                description: 'Self-contained topic package test v1.2',
                maintainers: ['octodev'],
              }),
            },
            records: v11Bundle.records.map((r) =>
              r.recordId === 'ingest:source:alpha_rss'
                ? {
                    ...r,
                    row: {
                      ...r.row,
                      code: 'export async function collect() { return [{ externalId: "upstream_v12", title: "v1.2" }]; }',
                    },
                  }
                : r,
            ),
          };

          const planV12 = await destApps.planPackageInstall({ bundle: v12Bundle });
          assert.equal(planV12.canFastCommit, false);
          assert.equal(planV12.overlappingRecords.length, 1);
          assert.equal(planV12.overlappingRecords[0]!.recordId, 'ingest:source:alpha_rss');
          assert.deepEqual(planV12.overlappingRecords[0]!.conflictingPaths, ['row.code']);

          // 5. Verify 1-Click Rollback restores v1.0.0 code & configuration while preserving ALL business rows in `ds_alpha_signals`!
          const rolled = await destApps.rollbackPackage({ appId: 'topic_alpha' });
          assert.equal(rolled.previousVersion, '1.1.0');
          assert.equal(rolled.version, '1.0.0');

          const detailAfterRollback = await destApps.getDetail('topic_alpha');
          assert.equal(detailAfterRollback.canRollback, false);
          assert.equal(await destRecords.exists('ingest:source:alpha_news'), false);

          const rowsAfterRollback = await destDbSvc.query({
            sql: 'SELECT id, title, score FROM ds_alpha_signals ORDER BY id ASC',
            params: [],
            limit: 10,
          });
          assert.equal(rowsAfterRollback.rows.length, 2);
          assert.equal(rowsAfterRollback.rows[0]!.id, 'sig_row_1');
          assert.equal(rowsAfterRollback.rows[1]!.id, 'sig_row_2');
          assert.equal(rowsAfterRollback.rows[1]!.score, 95);
        } finally {
          destApps.close();
          await destBus.drain(300);
        }
      } finally {
        await destDb.close();
        await rm(destTmp, { recursive: true, force: true });
      }
    } finally {
      apps.close();
      await eventBus.drain(300);
    }
  } finally {
    await coldDb.close();
    await rm(coldTmp, { recursive: true, force: true });
  }
});

test('universal context-driven capability extensions, extensible settings groups, and zero-agent-coupling microkernel package lifecycle', async () => {
  const db = await openTestDb();
  const tmp = await mkdtemp(join(tmpdir(), 'omniweaver-ioc-decouple-'));
  try {
    const eventBus = createEventBus();
    const dbService = createDbService(db);
    const audit = createAuditService(db);
    const graph = createGraphService(db);
    const confirmTokens = new ConfirmationTokenStore('ioc-decouple-key');
    const box = createSecretBox('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const settings = createSettingsStore(db, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const vault = createVault(db, box);
    const files = createFileService({ rootDir: tmp, signingSecret: 'ioc-decouple-key' });
    const records = createRecordService({
      db,
      graph,
      audit,
      eventBus,
      confirmTokens,
      getAppManifest: async (appId) => {
        const r = await db.query('SELECT files FROM public.platform_apps WHERE id = $1', [appId]);
        return r.rows[0] ? parseManifest(r.rows[0].files as Record<string, string>) : undefined;
      },
      appExists: async (appId) =>
        Boolean((await db.query('SELECT 1 FROM public.platform_apps WHERE id = $1', [appId])).rows[0]),
    });
    const apps = createAppService({
      db,
      dbService,
      eventBus,
      graph,
      files,
      records,
      audit,
      confirmTokens,
      vault,
      settings,
    });

    try {
      await apps.bootstrapPreinstalledRegistry();

      // 1. Register a notification channel and a site driver, then create a brand-new 3rd-party app (`custom_podcast`)
      //    that uses both AI (`@omniweaver/apps/agent`) and Notify (`@omniweaver/records/notify/channel/pod_alerts`)
      //    and contributes declarative settings into BOTH `group: "ai"` (studio tab) and `group: "general"` (built-in tab).
      await apps.callAction('notify.channels_save', {
        channelId: 'pod_alerts',
        name: 'Podcast Alerts',
        kind: 'webhook',
        secrets: { webhookUrl: 'https://example.com/hook' },
      });
      await apps.callAction('accounts.register_site', {
        siteKey: 'podcast-vip',
        name: 'Podcast VIP',
        loginMethods: ['cookie'],
        siteConfig: { primaryDomains: ['example.com'], loggedInCookies: ['sid'] },
        driverCode: 'export async function verify() { return { valid: true, identityLabel: "vip" }; }',
      });

      await apps.create({
        files: {
          'manifest.json': JSON.stringify({
            id: 'custom_podcast',
            name: 'Custom Podcast Studio',
            version: '1.0.0',
            description: 'Third-party podcast app testing zero-edit capability extension slots.',
            entry: 'index.ts',
            contributes: {
              settings: [
                {
                  id: 'ai_podcast_guardrails',
                  title: 'Podcast AI Guardrails',
                  group: 'ai',
                  order: 90,
                  action: 'get_ai_guardrails',
                },
                {
                  id: 'general_podcast_prefs',
                  title: 'Podcast General Prefs',
                  group: 'general',
                  order: 60,
                  action: 'get_general_prefs',
                },
              ],
            },
            actions: [
              {
                name: 'get_ai_guardrails',
                title: 'Podcast AI Guardrails',
                description: 'Return declarative AI guardrail settings contributed into the AI studio tab.',
                public: false,
                inputSchema: { type: 'object', properties: {}, required: [] },
              },
              {
                name: 'get_general_prefs',
                title: 'Podcast General Prefs',
                description: 'Return declarative preferences contributed into the General tab.',
                public: false,
                inputSchema: { type: 'object', properties: {}, required: [] },
              },
            ],
          }),
          'index.ts': `
            import type { AppContext } from '@omniweaver/sdk';
            import { complete } from '@omniweaver/apps/agent';
            import { send } from '@omniweaver/apps/notify';
            import podChannel from '@omniweaver/records/notify/channel/pod_alerts';
            export async function run_digest(ctx: AppContext) {
              const res = await complete(ctx, { messages: [{ role: 'user', content: 'Summarize' }] });
              await send(ctx, { channel: podChannel, title: 'Digest', body: res.content });
              return { ok: true };
            }
            export async function get_ai_guardrails() {
              return {
                sections: [
                  {
                    id: 'pod_ai_sec',
                    sectionTitle: 'Podcast AI Guardrails',
                    rows: [{ id: 'strict_quotes', kind: 'toggle', label: 'Strict Verbatim Quotes', value: true }],
                  },
                ],
              };
            }
            export async function get_general_prefs() {
              return {
                sections: [
                  {
                    id: 'pod_gen_sec',
                    sectionTitle: 'Podcast Defaults',
                    rows: [{ id: 'lang_hint', kind: 'info', label: 'Audio Mode', badge: 'Stereo' }],
                  },
                ],
              };
            }
          `,
        },
      });

      // 2. Verify `platform.consumer_controls`: BOTH `agent` (model selector + contextual assistant CTA) and `notify`
      //    (delivery channel selector) automatically light up for `custom_podcast` with ZERO edits to `agent` or `notify`!
      const ctrlBlocks = await apps.evaluateBlockExtensions('platform.consumer_controls', {
        consumerKey: 'custom_podcast',
        assistant: {
          id: 'pod_tune_cta',
          label: 'Tune Podcast Digest with AI',
          prompt: 'Help tune custom_podcast digest rules',
        },
      });
      const allControls = ctrlBlocks.flatMap((b) => {
        const blk = b.blocks as { controls?: Array<Record<string, unknown>> };
        return blk.controls ?? [];
      });
      assert.ok(allControls.some((c) => c.id === 'agent_route_custom_podcast' && c.kind === 'select'));
      assert.ok(allControls.some((c) => c.id === 'notify_route_custom_podcast' && c.kind === 'select'));
      assert.ok(
        allControls.some(
          (c) =>
            c.id === 'pod_tune_cta' &&
            c.kind === 'action' &&
            (c.navigate as { route?: string })?.route === 'app:agent:assistant',
        ),
      );

      // 3. Verify `platform.object_settings`: BOTH `agent` and `notify` return declarative settings sections
      const objBlocks = await apps.evaluateBlockExtensions('platform.object_settings', {
        consumerKey: 'custom_podcast',
        assistant: {
          id: 'pod_obj_assist',
          sectionTitle: 'AI Podcast Assistant',
          label: 'Customize feed',
          buttonLabel: 'Open Assistant',
          prompt: 'Tune custom_podcast',
        },
      });
      const allObjSections = objBlocks.flatMap((b) => {
        const blk = b.blocks as { sections?: Array<Record<string, unknown>> };
        return blk.sections ?? [];
      });
      assert.ok(allObjSections.some((s) => s.id === 'agent_route_sec_custom_podcast'));
      assert.ok(allObjSections.some((s) => s.id === 'pod_obj_assist_sec'));
      assert.ok(allObjSections.some((s) => s.id === 'notify_route_sec_custom_podcast'));

      // 4. Verify `platform.auth_inspector`: `planPackageInstall` resolves `connectModal` dynamically from `accounts`
      //    without `service.ts` or `agent` hardcoding `accounts` or `ui/connect.html`.
      const authPlan = await apps.planPackageInstall({
        bundle: {
          appId: 'pod_feed_pkg',
          version: '1.0.0',
          files: {
            'manifest.json': JSON.stringify({
              id: 'pod_feed_pkg',
              name: 'Podcast Feed Pkg',
              version: '1.0.0',
              description: 'Package requiring podcast-vip login.',
            }),
          },
          records: [
            {
              recordId: 'ingest:source:pod_vip_src',
              hostApp: 'ingest',
              recordType: 'source',
              recordKey: 'pod_vip_src',
              row: {
                source_id: 'pod_vip_src',
                name: 'VIP Feed',
                type: 'custom',
                url: 'https://example.com/vip',
                code: 'export async function collect() { return []; }',
                allow_anonymous: false,
                auth_mode: 'pool',
                auth_site_key: 'podcast-vip',
                enabled: false,
              },
              children: {},
            },
          ],
        },
      });
      assert.equal(authPlan.requiredAuthSites.length, 1);
      assert.equal(authPlan.requiredAuthSites[0]!.siteKey, 'podcast-vip');
      assert.equal(authPlan.requiredAuthSites[0]!.connected, false);
      assert.deepEqual(authPlan.requiredAuthSites[0]!.connectModal, {
        appId: 'accounts',
        entry: 'ui/connect.html',
        params: { siteKey: 'podcast-vip' },
      });

      // 5. Verify extensible settings groups & declarative `platform.package_copilot_ui` contribution
      const contribs = await apps.listContributions();
      const aiGroup = contribs.settingsGroups.find((g) => g.id === 'ai');
      assert.ok(aiGroup);
      assert.deepEqual(
        aiGroup!.sections.map((s) => s.id),
        ['agent:models', 'custom_podcast:ai_podcast_guardrails'],
      );
      const generalGroup = contribs.settingsGroups.find((g) => g.id === 'general');
      assert.ok(generalGroup);
      assert.deepEqual(
        generalGroup!.sections.map((s) => s.id),
        ['custom_podcast:general_podcast_prefs'],
      );
      const copilotUis = contribs.extensions['platform.package_copilot_ui'] as Array<{
        appId: string;
        entry?: string;
        fullscreenRoute?: string;
      }>;
      assert.equal(copilotUis.length, 1);
      assert.equal(copilotUis[0]!.appId, 'agent');
      assert.equal(copilotUis[0]!.entry, 'ui/assistant.html');
      assert.equal(copilotUis[0]!.fullscreenRoute, 'app:agent:assistant');
    } finally {
      apps.close();
      await eventBus.drain(300);
    }
  } finally {
    await db.close();
    await rm(tmp, { recursive: true, force: true });
  }

  // 6. Verify 100% zero-`agent` microkernel operation: when NO `agent` app is installed at all,
  //    `startPackageAssistantTask` executes deterministic direct import & .zip export with zero errors!
  const bareDb = await openTestDb();
  const bareTmp = await mkdtemp(join(tmpdir(), 'omniweaver-no-agent-'));
  try {
    const bareBus = createEventBus();
    const bareDbSvc = createDbService(bareDb);
    const bareAudit = createAuditService(bareDb);
    const bareGraph = createGraphService(bareDb);
    const bareTokens = new ConfirmationTokenStore('bare-key');
    const bareFiles = createFileService({ rootDir: bareTmp, signingSecret: 'bare-key' });
    const bareRecords = createRecordService({
      db: bareDb,
      graph: bareGraph,
      audit: bareAudit,
      eventBus: bareBus,
      confirmTokens: bareTokens,
      getAppManifest: async (appId) => {
        const r = await bareDb.query('SELECT files FROM public.platform_apps WHERE id = $1', [appId]);
        return r.rows[0] ? parseManifest(r.rows[0].files as Record<string, string>) : undefined;
      },
      appExists: async (appId) =>
        Boolean((await bareDb.query('SELECT 1 FROM public.platform_apps WHERE id = $1', [appId])).rows[0]),
    });
    const bareApps = createAppService({
      db: bareDb,
      dbService: bareDbSvc,
      eventBus: bareBus,
      graph: bareGraph,
      files: bareFiles,
      records: bareRecords,
      audit: bareAudit,
      confirmTokens: bareTokens,
    });
    try {
      await bareApps.create({
        files: {
          'manifest.json': JSON.stringify({
            id: 'solo_tool',
            name: 'Solo Tool',
            version: '1.0.0',
            description: 'Standalone app on a zero-AI microkernel.',
            entry: 'index.ts',
            actions: [
              {
                name: 'ping',
                title: 'Ping',
                description: 'Health ping.',
                public: true,
                inputSchema: { type: 'object', properties: {}, required: [] },
              },
            ],
          }),
          'index.ts': 'export async function ping() { return { pong: true }; }',
        },
      });

      const packedDirect = await bareApps.startPackageAssistantTask({
        task: 'pack',
        appId: 'solo_tool',
      });
      assert.equal(packedDirect.mode, 'direct');
      assert.ok('download' in packedDirect && packedDirect.download?.url);
      const zipId = packedDirect.download!.url.split('/').pop()!;
      const consumed = bareApps.consumeExportedZip(zipId);
      assert.ok(consumed);

      // Uninstall `solo_tool`, then re-import it via `startPackageAssistantTask` with zero `agent` installed
      const uninstPreview = await bareApps.previewUninstall('solo_tool');
      await bareApps.uninstall('solo_tool', { confirmToken: uninstPreview.confirmToken! });

      const staged = bareApps.stagePackageZip(consumed!.zip, consumed!.filename);
      const importedDirect = await bareApps.startPackageAssistantTask({
        task: 'import',
        stagedPackageId: staged.stagedPackageId,
      });
      assert.equal(importedDirect.mode, 'direct');
      assert.ok('committed' in importedDirect && importedDirect.committed === true);
      const pingOut = await bareApps.callAction('solo_tool.ping', {});
      assert.deepEqual(pingOut.output, { pong: true });
    } finally {
      bareApps.close();
      await bareBus.drain(200);
    }
  } finally {
    await bareDb.close();
    await rm(bareTmp, { recursive: true, force: true });
  }
});

test('modular HTML UI compilation inlines local CSS, bundles local JS modules, and enforces cross-app UI security scan recursively', async () => {
  const { createAppCompiler, scanHtmlDependencies } = await import('../src/apps/compiler.ts');
  const files: Record<string, string> = {
    'ui/index.css': '.card { color: var(--omni-text); }',
    'ui/helper.js': `export function greet(name) { return 'hi:' + name; }`,
    'ui/bad.js': `export function leak() { return window.omni.action('other_app.secret', {}); }`,
    'ui/index.html': `<!doctype html><html><head><link rel="stylesheet" href="./index.css" /></head><body><script type="module">import { greet } from './helper.js'; console.log(greet('omni'));</script></body></html>`,
    'ui/bad.html': `<!doctype html><html><body><script type="module">import { leak } from './bad.js'; leak();</script></body></html>`,
  };

  const okScan = scanHtmlDependencies(files['ui/index.html']!, {
    ownerAppId: 'my_app',
    appFiles: files,
    entryPath: 'ui/index.html',
  });
  assert.equal(okScan.securityViolations.length, 0);

  const badScan = scanHtmlDependencies(files['ui/bad.html']!, {
    ownerAppId: 'my_app',
    appFiles: files,
    entryPath: 'ui/bad.html',
  });
  assert.ok(badScan.securityViolations.some((v) => v.includes('CROSS_APP_UI_ACTION_FORBIDDEN')));

  const compiler = createAppCompiler({
    loadApp: async () => undefined,
    recordExists: async () => false,
  });
  const compiled = await compiler.compileHtmlPage(files['ui/index.html']!, 'mod-ui-test', {
    appFiles: files,
    entryPath: 'ui/index.html',
  });
  assert.ok(compiled.html.includes('data-omni-inlined="ui/index.css"'));
  assert.ok(compiled.html.includes('.card { color: var(--omni-text); }'));
  assert.ok(!/from\s+['"]\.\/helper\.js['"]/.test(compiled.html));
  assert.ok(compiled.html.includes('hi:'));
});
