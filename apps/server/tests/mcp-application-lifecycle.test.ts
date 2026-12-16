import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { openApplications } from '../src/applications/catalog.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import { createOmniMcpServer, type McpServices } from '../src/ai/mcp/server.ts';
import { setup } from './helpers.ts';

for (const compact of [false, true])
  test(
    'connected MCP discovery tracks application changes without duplicate registrations: compact=' +
      compact,
    async (t) => {
      const app = await setup();
      t.after(() => app.db.close());
      const catalog = await openApplications(app.db, 'empty');
      let listeners = 0;
      const applications = {
        ...catalog,
        onChange(listener: () => void) {
          const off = catalog.onChange(listener);
          listeners++;
          return () => {
            off();
            listeners--;
          };
        },
      };
      const server = createOmniMcpServer(
        {
          applications,
          settings: app.settingsStore,
          docsRoot: '/unavailable',
          skillsRoot: defaultSkillsRoot,
        } as McpServices,
        undefined,
        undefined,
        undefined,
        compact,
      );
      const [local, remote] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '1' });
      await server.connect(remote);
      await client.connect(local);
      t.after(async () => {
        await client.close();
        await server.close();
      });
      async function verify(active: boolean) {
        const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
        const resources = (await client.listResources()).resources.map(
          (r) => r.uri,
        );
        const templates = (
          await client.listResourceTemplates()
        ).resourceTemplates.map((r) => r.uriTemplate);
        const tools = (await client.listTools()).tools.map((t) => t.name);
        for (const values of [prompts, resources, templates, tools])
          assert.equal(values.length, new Set(values).size);
        assert.ok(prompts.includes('omniweaver:start'));
        assert.equal(prompts.includes('omniweaver:add-source'), active);
        assert.equal(
          resources.includes('omniweaver://skills/omniweaver-add-source'),
          active,
        );
        assert.equal(
          templates.includes('omniweaver://sources/{id}/code'),
          active,
        );
        assert.equal(
          templates.includes('omniweaver://items/{id}/body'),
          active,
        );
        assert.equal(
          templates.includes('omniweaver://adapters/{id}/package'),
          active,
        );
        if (compact) assert.equal(tools.length, 6);
        else assert.equal(tools.includes('sources_list'), active);
      }
      await verify(false);
      for (const action of [
        'install',
        'disable',
        'enable',
        'uninstall',
      ] as const) {
        await applications.change({
          id: 'collection',
          action,
          revision: applications.list().revision,
        });
        const active = applications.enabled('collection');
        await verify(active);
        const prompt = {
          name: 'omniweaver:add-source',
          arguments: { task: 'test' },
        };
        if (active) assert.ok((await client.getPrompt(prompt)).messages.length);
        else await assert.rejects(client.getPrompt(prompt));
      }
      assert.equal(listeners, 1);
      await client.close();
      await server.close();
      assert.equal(listeners, 0);
    },
  );
