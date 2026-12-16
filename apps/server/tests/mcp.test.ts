import { createRepairService } from './repair-fixture.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createAuthService } from '../src/auth/service.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createMcpStore } from '../src/persistence/mcp-store.ts';
import { createSecretStore } from '../src/persistence/secrets.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createSettingsStore } from '../src/persistence/settings.ts';
import { createSourceService } from '../src/source/service.ts';
import { createRepairStore } from '../src/persistence/repair-store.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { createPlatformBrowserService } from '../src/browser/service.ts';
import {openApplications} from '../src/applications/catalog.ts';
import {installedPolicy} from '../src/applications/packages.ts';
import {createPolicies} from '../src/policies/service.ts';
import { embeddedDatabase } from './helpers.ts';

test('MCP server exposes the full v2 tool surface and returns structured auth discovery', async () => {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const token = 'test-only-token-not-for-real-deployment';
  const secrets = createSecretStore(db, { apiToken: token });
  const settings = createSettingsStore(db, { apiToken: token });
  const authStore = createAuthStore(db, { apiToken: token });
  const mcpStore = createMcpStore(db);
  const conversations = createConversationStore(db);
  const locks = createLockManager();
  const assets = createFileAssetStore('/tmp/omniweaver-mcp-test-assets');
  const engine = createCollectorEngine({ execute: fixtureExecute,
    store: createCollectionStore(db),
    capabilities: () => ({}),
  });
  await engine.initialize();
  const llm = createLlmClient();
  const llmSettings = createLlmSettings(settings, llm);
  const repair = createRepairService({
    engine,
    store: createRepairStore(db),
    settings: llmSettings,
    llm,
  });
  const auth = createAuthService({ execute: fixtureExecute,
    store: authStore,
    assets,
    locks,
    publicBaseUrl: 'http://127.0.0.1:3000',
  });
  const sources = createSourceService({ engine, locks });
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const applications=await openApplications(db);
  const server = createOmniMcpServer({
    applications,
    policies:createPolicies(settings,fixtureExecute,key=>installedPolicy(db,key)),
    operationExecutor:fixtureExecute,
    engine,
    sources,
    auth,
    authStore,
    conversations,
    mcp: mcpStore,
    secrets,
    settings,
    llmSettings,
    llm,
    repair,
    assets,
    temporaryAssets: assets,
    browser: createPlatformBrowserService({
      assets,
      engine,
      secrets,
    }),
    docsRoot: `${root}docs`,
    skillsRoot: `${root}skills/operator`,
    projectRoot: root,
    publicBaseUrl: 'http://127.0.0.1:3000',
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  try {
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    const expectedTools = JSON.parse(
      await readFile(
        new URL('./fixtures/ai-tools.json', import.meta.url),
        'utf8',
      ),
    ) as Array<{ name: string }>;
    assert.deepEqual(
      [...names].sort(),
      expectedTools.map((tool) => tool.name).sort(),
    );
    const declaredSkillTools = new Set(
      (
        await readFile(
          new URL(
            '../../../skills/operator/omniweaver-add-source/SKILL.md',
            import.meta.url,
          ),
          'utf8',
        )
      )
        .match(/omniweaver-tools:\s*"([^"]+)"/)?.[1]
        ?.split(/\s+/) ?? [],
    );
    for (const name of declaredSkillTools)
      assert.ok(names.includes(name), name);
    for (const name of [
      'platform_overview',
      'sources_list',
      'sources_summary',
      'auth_drivers_list',
      'auth_sites_list',
      'auth_sites_login',
      'auth_connections_rename',
      'auth_login_start',
      'conversations_list',
      'mcp_clients_list',
    ])
      assert.ok(names.includes(name), name);
    const contract = await client.callTool({
      name: 'platform_contract',
      arguments: {},
    });
    assert.equal(contract.isError, undefined);
    const structured = contract.structuredContent as Record<string, any>;
    assert.equal(structured.authApiVersion, 1);
    assert.ok(Array.isArray(structured.authCapabilities));
    assert.match(structured.authDeclarations, /interface AuthSdk/);
    const groups = await client.callTool({
      name: 'auth_drivers_list',
      arguments: {},
    });
    assert.equal(groups.isError, undefined);
    assert.deepEqual(
      (groups.structuredContent as { items: unknown[] }).items,
      [],
    );
    const pollingSource = await client.callTool({
      name: 'sources_create',
      arguments: {
        name: 'Polling fixture', enabled: false, url: 'https://www.publisher.example/feed', type: 'custom',
        code: 'export default async function collect() { return []; }',
      },
    });
    assert.equal(pollingSource.isError, undefined);
    assert.equal((pollingSource.structuredContent as { scheduleGroup: string }).scheduleGroup, 'publisher.example');
    const sourceId = (pollingSource.structuredContent as { id: string }).id;
    const first = await engine.runSource(sourceId);
    const second = await engine.runSource(sourceId);
    const page = async (offset: number) => {
      const result = await client.callTool({
        name: 'runs_list',
        arguments: { sourceId, limit: 1, offset },
      });
      return (result.structuredContent as { items: { id: string }[] }).items.map(r => r.id);
    };
    assert.deepEqual(await page(0), [second.id]);
    assert.deepEqual(await page(1), [first.id]);
    assert.deepEqual(await page(2), []);
    const summary=await client.callTool({name:'collection__run_summary',arguments:{sourceId}});
    assert.ok(!summary.isError);
    assert.deepEqual(summary.structuredContent,{result:{'成功率':'100.0%','已结束':2,'成功':2,'失败':0,'中断':0,'进行中':0}});
    for (const catalogOnly of [true, false]) {
      const reply = await client.callTool({
        name: 'sources_list',
        arguments: { query: 'Polling fixture', catalogOnly, limit: 1, offset: 0 },
      });
      const {items, ...counts} = reply.structuredContent as {items: {id: string}[]};
      assert.deepEqual(items.map(item => item.id), [sourceId]);
      assert.deepEqual(counts, {
        total: 1, enabled: 0, typeCounts: { custom: 1 }, failing: 0, offset: 0, limit: 1,
      });
    }
    const sourceStandard = await client.callTool({
      name: 'skills_read',
      arguments: {
        id: 'omniweaver-overview',
        path: 'references/source-standard.md',
      },
    });
    assert.equal(sourceStandard.isError, undefined);
    assert.match(
      (sourceStandard.structuredContent as { content: string }).content,
      /externalId/,
    );
    const resources = await client.listResources();
    assert.ok(
      resources.resources.some(
        (resource) => resource.uri === 'omniweaver://docs/dynamic-auth-spec',
      ),
    );
    const bootstrap = await client.callTool({
      name: 'context_bootstrap',
      arguments: {},
    });
    assert.equal(bootstrap.isError, undefined);
    assert.equal(
      (bootstrap.structuredContent as { base: string }).base.length > 0,
      true,
    );
    assert.ok(
      Array.isArray(
        (bootstrap.structuredContent as { skills: unknown[] }).skills,
      ),
    );
    assert.equal(names.includes('roles_list'), false);
    const prompts = await client.listPrompts();
    // Task prompts are derived from the operator Skill catalog; a new Skill must
    // appear automatically and no stale alias may survive a rename.
    for (const name of [
      'omniweaver:overview',
      'omniweaver:add-source',
      'omniweaver:repair-source',
      'omniweaver:source-auth',
      'omniweaver:source-sdk',
    ])
      assert.ok(
        prompts.prompts.some((prompt) => prompt.name === name),
        name,
      );
    assert.equal(
      prompts.prompts.some(
        (prompt) => prompt.name === 'omniweaver:research-web',
      ),
      false,
    );
    assert.equal(
      prompts.prompts.some((prompt) => prompt.name === 'auth-administrator'),
      false,
    );
  } finally {
    await client.close();
    await server.close();
    await auth.close();
    await db.close();
  }
});
