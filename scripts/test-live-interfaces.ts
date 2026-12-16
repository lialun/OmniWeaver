import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createOmniMcpServer } from '../apps/server/src/ai/mcp/server.ts';
import { createUiAgentService } from '../apps/server/src/ai/agent.ts';
import { defaultSkillsRoot } from '../apps/server/src/ai/context.ts';
import { createConversationStore } from '../apps/server/src/persistence/conversation-store.ts';
// Opt-in external checks. Only a fixed public test site and an explicitly
// selected loopback model are allowed. Never open the instance database.
import { failureCodeOf } from '@omniweaver/collector-engine';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import {
  createHttpBroker,
  createDohResolver,
} from '@omniweaver/collector-sdk/host';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup, embeddedDatabase } from '../apps/server/tests/helpers.ts';
import { openApplications } from '../apps/server/src/applications/catalog.ts';
import { createLlmClient } from '../apps/server/src/ai/llm/client.ts';
import { createLlmSettings } from '../apps/server/src/ai/llm/settings.ts';
import { readFile } from 'node:fs/promises';
import { createArticleTranslations } from '../apps/server/src/source/translation.ts';
import { createTaskStore } from '../apps/server/src/persistence/task-store.ts';
import { createTaskService } from '../apps/server/src/tasks/service.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../apps/server/src/ai/tools/index.ts';
import { platformLanguageKey } from '../apps/server/src/persistence/settings.ts';

const { values } = parseArgs({
  options: {
    'model-port': { type: 'string' },
    model: { type: 'string' },
    rounds: { type: 'string', default: '1' },
    site: { type: 'boolean' },
    doh: { type: 'boolean' },
  },
});
if (!values.site && !values['model-port'])
  throw Error('Use --site [--doh] or --model-port PORT [--model NAME]');
let failures = 0;
async function verify(name: string, operation: () => Promise<void>) {
  try {
    await operation();
    console.log('PASS', name);
  } catch (error) {
    failures++;
    const code = (error as { code?: unknown })?.code;
    console.error(
      'FAIL',
      name,
      typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code)
        ? code
        : 'CHECK_FAILED',
    );
  }
}

if (values.site)
  await verify(
    'public collector, HTTPS, storage and repeated identity',
    async () => {
      const request = createHttpBroker(
        { timeoutMs: 15000, maxTextBytes: 65536, maxRedirects: 0 },
        values.doh
          ? {
              resolve: createDohResolver({
                url: 'https://dns.alidns.com/resolve',
                bootstrapAddress: '223.5.5.5',
              }),
            }
          : {},
      );
      const { db, engine, store } = await setup({
        database: embeddedDatabase(),
        request,
      });
      try {
        const source = await engine.saveSource({
          type: 'custom',
          url: 'https://example.com/',
          name: 'Public example',
          enabled: false,
          code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
      export default async function run(ctx:CollectorContext){
        const page=await ctx.http.request({url:ctx.sourceUrl});
        if(page.status!==200) return ctx.fail('PUBLIC_HTTP_FAILED','Unexpected response');
        const rows=await ctx.html.query(page.text,{fields:{title:'title'}});
        if(rows[0]?.title!=='Example Domain')return ctx.fail('PUBLIC_TITLE_FAILED','Unexpected title');
        return [{externalId:'public-example',title:rows[0].title,url:ctx.sourceUrl,content:rows[0].title}];
      }`,
        });
        let id: string | undefined;
        for (let n = 0; n < 2; n++) {
          const run = await engine.runSource(source.id);
          if (run.status !== 'succeeded')
            throw Object.assign(Error(), {
              code: failureCodeOf(run.error) ?? 'PUBLIC_COLLECTION_FAILED',
            });
          const rows = await store.listItems(source.id, 10, 0);
          assert.equal(rows.length, 1);
          assert.equal(rows[0].title, 'Example Domain');
          if (id) assert.equal(rows[0].id, id);
          id = rows[0].id;
        }
      } finally {
        await db.close();
      }
    },
  );

if (values['model-port']) {
  const rounds = Number(values.rounds);
  assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10);
  const port = Number(values['model-port']);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const endpoint = 'http://127.0.0.1:' + port + '/v1';
  const model = values.model ?? 'default_model';
  const { db, engine, store, settingsStore } = await setup({
    database: embeddedDatabase(),
  });
  try {
    const client = createLlmClient();
    const configure = () =>
      createLlmSettings(
        settingsStore,
        client,
        async () => undefined,
        undefined,
        undefined,
        fixtureExecute,
      );
    const settings = configure();
    const saved = await settings.changeAdapter({
      action: 'save',
      expectedRevision: null,
      definition: {
        key: 'local-smoke',
        name: 'Local smoke',
        code: await readFile(
          new URL('../examples/json-model-adapter.ts.txt', import.meta.url),
          'utf8',
        ),
      },
    });
    await settings.manage({
      action: 'save',
      endpoint,
      model,
      adapterKey: 'local-smoke',
    });
    await settings.update({ enabled: true, backgroundEnabled: true });
    const restored = configure();
    const connection = await restored.getPrivate();
    assert.ok(
      connection.modelAdapter &&
        connection.modelAdapter.revision ===
          (saved as { revision: string }).revision,
      'MODEL_ADAPTER_NOT_BOUND',
    );
    for (const mode of ['basic', 'stream', 'json', 'tools'] as const) {
      const count = mode === 'json' || mode === 'tools' ? rounds : 1;
      for (let i = 1; i <= count; i++)
        await verify(
          'local model through saved adapter ' + mode + ' ' + i + '/' + count,
          async () => {
            assert.equal((await restored.test({ mode })).mode, mode);
          },
        );
    }
    await verify(
      'built-in Chat reads a unique local label saved through MCP',
      async () => {
        const apps = await openApplications(db);
        const shared = {
          applications: apps,
          settings: settingsStore,
          llmSettings: restored,
          skillsRoot: defaultSkillsRoot,
        } as PlatformServices;
        const tools = createPlatformTools(shared);
        const server = createOmniMcpServer(shared, tools);
        const [connected, service] = InMemoryTransport.createLinkedPair();
        await server.connect(service);
        const mcp = new Client({ name: 'local-acceptance', version: '1' });
        try {
          await mcp.connect(connected);
          const title = '门店' + randomUUID().slice(0, 8);
          const saved = await mcp.callTool({
            name: 'platform_applications_change',
            arguments: {
              id: 'collection',
              action: 'rename',
              view: 'source.list',
              title,
              revision: apps.list().revision,
            },
          });
          assert.ok(!saved.isError);
          // Keep discovery intact, restrict effects in this isolated acceptance instance.
          const reads = [
            'platform_applications_list',
            'platform_tools_find',
            'platform_tool_describe',
            'platform_overview',
            'platform_contract',
            'skills_list',
            'skills_read',
          ];
          let readCatalog = false;
          let allowRename = false;
          let changed = false;
          const replacement = '运营数据';
          const agent = createUiAgentService({
            settings: restored,
            settingsStore,
            conversations: createConversationStore(db),
            skillsRoot: defaultSkillsRoot,
            applications: apps,
            tools: {
              ...tools,
              call: async (name, input, ctx) => {
                const op = input as Record<string, unknown>;
                const permitted =
                  allowRename &&
                  !changed &&
                  name === 'platform_applications_change' &&
                  op?.id === 'collection' &&
                  op.action === 'rename' &&
                  op.view === 'source.list' &&
                  op.title === replacement;
                if (!reads.includes(name) && !permitted)
                  throw Error('TEST_OUT_OF_SCOPE');
                console.log('Chat request', name);
                const result = await tools.call(name, input, ctx);
                if (name === 'platform_applications_list') readCatalog = true;
                if (permitted) changed = true;
                return result;
              },
            },
          });
          const result = await agent.chat(
            {
              message:
                '请查看当前已安装的应用目录。数据采集应用的数据中心入口现在的本机自定义名称是什么？只回答当前名称，不要修改任何设置。',
            },
            AbortSignal.timeout(90000),
          );
          // Compact calls have a dispatcher name in the agent transcript.
          // Count the successful registry operation, not the dispatch envelope.
          if (!readCatalog)
            throw Object.assign(Error(), { code: 'APP_LIST_NOT_READ' });
          if (!result.message.includes(title))
            throw Object.assign(Error(), { code: 'APP_LABEL_NOT_RETURNED' });
          await verify(
            'MCP observes the exact label written by built-in Chat',
            async () => {
              allowRename = true;
              await agent.chat(
                {
                  conversationId: result.conversationId,
                  message:
                    '请把刚才查询的数据中心入口改名为“运营数据”。我确认执行本次改名，保留其他设置。改完请核对。',
                },
                AbortSignal.timeout(90000),
              );
              if (!changed)
                throw Object.assign(Error(), { code: 'CHAT_RENAME_NOT_SAVED' });
              const readback = await mcp.callTool({
                name: 'platform_applications_list',
                arguments: {},
              });
              if (readback.isError)
                throw Object.assign(Error(), { code: 'MCP_CATALOG_FAILED' });
              const catalog = readback.structuredContent as {
                items: { id: string; customTitles: Record<string, string> }[];
              };
              if (!Array.isArray(catalog?.items))
                throw Object.assign(Error(), { code: 'MCP_CATALOG_INVALID' });
              if (
                catalog.items.find((item) => item.id === 'collection')
                  ?.customTitles['source.list'] !== replacement
              )
                throw Object.assign(Error(), {
                  code: 'APP_RENAME_NOT_CONFIRMED',
                });
            },
          );
        } finally {
          await mcp.close();
          await server.close();
        }
      },
    );
    await verify(
      'official translation, model call, persisted Chinese text and intact original',
      async () => {
        await settingsStore.set(platformLanguageKey, 'zh');
        const apps = await openApplications(db);
        const taskStore = createTaskStore(db);
        const translations = createArticleTranslations({
          db,
          settings: settingsStore,
          getTask: taskStore.get,
          modelReady: async () => true,
        });
        const shared = {
          applications: apps,
          settings: settingsStore,
          llmSettings: restored,
          articleTranslations: translations,
        } as PlatformServices;
        const tools = createPlatformTools(shared);
        const tasks = createTaskService({
          store: taskStore,
          settings: restored,
          llm: client,
          tools: () => tools,
          applicationWorkflow: apps.workflow,
          execute: fixtureExecute,
          collectionGate: translations.collectionGate,
          canSchedule: translations.canSchedule,
        });
        shared.tasks = tasks;
        try {
          const ref = { application: 'translation' };
          const plan = await tasks.reviewPackage({ package: ref });
          const { taskId, name, release } = await tasks.installPackage({
            package: ref,
            review: plan.review,
          });
          const resumed = await tasks.changePublication({
            name,
            release,
            action: 'resume',
          });
          await tasks.changePublication({
            name,
            release: taskId + ':' + resumed.revision,
            action: 'enable_trigger',
          });
          await translations.configure({ enabled: true, taskId });
          const source = await engine.saveSource({
            type: 'custom',
            name: 'Synthetic',
            url: 'https://fixture.invalid',
            enabled: false,
            code: 'export default async()=>[]',
          });
          const run = await store.startRun(source);
          const title = 'City adds two bus routes';
          const content =
            'The city will open two new bus routes on Monday. The first bus leaves at 7:30.';
          await store.complete(
            run.id,
            source.id,
            [{ externalId: 'news', title, content }],
            [],
          );
          await tasks.tick();
          const deadline = Date.now() + 90000;
          for (;;) {
            const latest = (await tasks.get(taskId)).runs[0];
            if (latest && latest.status !== 'running') {
              if (latest.status !== 'succeeded')
                throw Object.assign(Error(), {
                  code: latest.errorCode ?? 'TASK_FAILED',
                });
              break;
            }
            assert.ok(Date.now() < deadline);
            await wait(100);
          }
          const [item] = await store.listItems(source.id, 1, 0);
          assert.equal(item.title, title);
          assert.equal(item.content, content);
          assert.equal(
            await translations.status(item.id, item.contentHash),
            'translated',
          );
          const [attached] = await translations.attach([item]);
          const translated = attached.translation;
          if (!translated || !/\p{Script=Han}/u.test(translated.title ?? ''))
            throw Object.assign(Error(), { code: 'TRANSLATION_TITLE' });
          if (!/公交|巴士|公共汽车|公車|公车/.test(translated.content ?? ''))
            throw Object.assign(Error(), { code: 'TRANSLATION_BUS' });
          if (!/7[:：]30|七点半|7点30分/.test(translated.content ?? ''))
            throw Object.assign(Error(), { code: 'TRANSLATION_TIME' });
        } finally {
          await tasks.close();
        }
      },
    );
  } finally {
    await db.close();
  }
}
if (failures) process.exitCode = 1;
