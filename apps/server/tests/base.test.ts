import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Database, SqlSession } from '../src/persistence/database.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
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
import { createAppMcpGateway } from '../src/mcp/app-gateway.ts';
import { createApiServer } from '../src/http/server.ts';
import { createTranslator, normalizeLocaleTag, resolveLocalizedText } from '../src/apps/i18n.ts';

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
  const eventBus = createEventBus();
  const secretOpts = { apiToken };
  const box = createSecretBox(secretOpts);
  const settings = createSettingsStore(db, secretOpts);
  const mcpStore = createMcpStore(db);
  const vault = createVault(db, box);
  const dbService = createDbService(db);
  const confirmTokens = new ConfirmationTokenStore();
  const audit = createAuditService(db);
  const graph = createGraphService(db);
  const telemetry = createTelemetryService({ secretValues: [apiToken, 'super-secret-cookie-val'] });
  const files = createFileService({ rootDir: filesRoot, signingSecret: apiToken });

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
  const appMcp = createAppMcpGateway({ apps, skillGate });

  const [devClientTx, devServerTx] = InMemoryTransport.createLinkedPair();
  const [appClientTx, appServerTx] = InMemoryTransport.createLinkedPair();
  const devClient = new Client({ name: 'dev-test', version: '1.0.0' });
  const appClient = new Client({ name: 'app-test', version: '1.0.0' });

  const httpServer = createApiServer({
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
      appMcp.connect(appServerTx),
      appClient.connect(appClientTx),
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
            },
          ],
          actions: [
            {
              name: 'save_page',
              title: '保存页面',
              description: '保存页面配置并自动分析虚拟 import 依赖与白名单',
              public: true,
              inputSchema: {
                type: 'object',
                properties: {
                  pageId: { type: 'string', description: '页面 ID' },
                  appId: { type: 'string', description: '所属应用 ID' },
                  title: { type: 'string', description: '标题' },
                  html: { type: 'string', description: 'HTML 内容' },
                },
                required: ['pageId', 'appId', 'title', 'html'],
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

    // 11. Business App MCP Gateway (`/api/mcp`)
    const discovered = await appClient.callTool({ name: 'discover', arguments: {} });
    assert.equal(discovered.isError, undefined);
    const discApps = ((discovered.structuredContent as { apps: Array<{ appId: string }> }).apps).map((a) => a.appId);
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

    const platformDiscover = await appClient.callTool({
      name: 'discover',
      arguments: { appId: 'platform' },
    });
    const pdJson = JSON.parse((platformDiscover.content as Array<{ text: string }>)[0]!.text) as {
      actions: Array<{ actionId: string }>;
    };
    const pdIds = pdJson.actions.map((a) => a.actionId);
    for (const id of [
      'platform.runtime_logs',
      'platform.events_recent',
      'platform.daemons_status',
      'platform.record_revisions',
      'platform.graph_inspect',
    ]) {
      assert.ok(pdIds.includes(id), `Expected ${id} in discover(platform)`);
    }

    const appLogsRes = await appClient.callTool({
      name: 'invoke',
      arguments: { actionId: 'platform.runtime_logs', input: { appId: 'accounts', limit: 5 } },
    });
    assert.equal(appLogsRes.isError, undefined);
    const appLogsObj = JSON.parse((appLogsRes.content as Array<{ text: string }>)[0]!.text) as {
      items: Array<{ target: string }>;
    };
    assert.ok(appLogsObj.items.some((x) => x.target === 'keepalive'));

    const appEventsRes = await appClient.callTool({
      name: 'invoke',
      arguments: { actionId: 'platform.events_recent', input: { limit: 5 } },
    });
    assert.equal(appEventsRes.isError, undefined);

    const appDaemonsRes = await appClient.callTool({
      name: 'invoke',
      arguments: { actionId: 'platform.daemons_status', input: {} },
    });
    assert.equal(appDaemonsRes.isError, undefined);

    const appGraphRes = await appClient.callTool({
      name: 'invoke',
      arguments: { actionId: 'platform.graph_inspect', input: { kind: 'app', id: 'accounts' } },
    });
    assert.equal(appGraphRes.isError, undefined);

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
    await appClient.close();
    await devMcp.close();
    await appMcp.close();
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

test('dbService and business MCP gateway normalize Date values to ISO strings instead of {} or ZodError', async () => {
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

  const mockApps = {
    listActions: async () => [{ actionId: 'demo.read_date', requiresSkills: [] }],
    callAction: async () => ({ output: { published_at: new Date(iso), nested: { arr: [new Date(iso)] } } }),
  } as unknown as Parameters<typeof createAppMcpGateway>[0]['apps'];
  const appMcp = createAppMcpGateway({ apps: mockApps, skillGate: new SkillGate() });
  const appClient = new Client({ name: 'date-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await appMcp.connect(serverTransport);
  await appClient.connect(clientTransport);
  try {
    const res = await appClient.callTool({ name: 'invoke', arguments: { actionId: 'demo.read_date', input: {} } });
    const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? '';
    const parsed = JSON.parse(text) as { published_at: unknown; nested: { arr: unknown[] } };
    assert.equal(parsed.published_at, iso);
    assert.deepEqual(parsed.nested.arr, [iso]);
  } finally {
    await appClient.close();
    await appMcp.close();
    await db.close();
  }
});
