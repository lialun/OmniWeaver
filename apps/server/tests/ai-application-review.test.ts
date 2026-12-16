import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createApplicationUpdates } from '../src/applications/updates.ts';
import { openApplications } from '../src/applications/catalog.ts';
import {
  installedPrompt,
  installedPolicy,
  readBundled,
} from '../src/applications/packages.ts';
import { createPolicies } from '../src/policies/service.ts';
import { createGuidanceService } from '../src/ai/guidance.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { createUiAgentService } from '../src/ai/agent.ts';
import { defaultSkillsRoot } from '../src/ai/context.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import type { applicationReviewSummary } from '../src/ai/resources.ts';

type Summary = ReturnType<typeof applicationReviewSummary>;
const id = 'research';
const prompt = 'research-assessment';
const key = prompt + '.md';
const uriFor = (summary: Summary, key: string) =>
  summary.moduleUriTemplate.replace('{key}', key);

test('Chat and compact MCP review a customized research release by key, pin pages and apply the reviewed merge', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db);
  const incoming = await readBundled(id);
  incoming.manifest.version = '9.0.0';
  incoming.manifest.prompts = incoming.manifest.prompts.filter(
    (name) => name !== 'chat-research',
  );
  delete incoming.modules['chat-research.md'];
  incoming.modules[key] += '\nNew criteria.\n' + '测试🔎'.repeat(5000);
  const policies = createPolicies(settingsStore, fixtureExecute, (name) =>
    installedPolicy(db, name),
  );
  const updates = createApplicationUpdates(
    db,
    applications,
    settingsStore,
    policies,
    async () => incoming,
  );
  const owner = 'Preserve local research criteria.';
  await createGuidanceService(settingsStore).change({
    action: 'save',
    definition: { id: prompt, description: 'Local criteria', content: owner },
    expectedRevision: null,
  });
  const settings = createLlmSettings(settingsStore, createLlmClient());
  const services = {
    applications,
    settings: settingsStore,
    updates,
    policies,
    llmSettings: settings,
    skillsRoot: defaultSkillsRoot,
    docsRoot: '/unavailable',
  } as PlatformServices;
  const tools = createPlatformTools(services);
  const connect = async (compact: boolean) => {
    const server = createOmniMcpServer(
      services,
      tools,
      undefined,
      undefined,
      compact,
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'release-review', version: '1' });
    t.after(async () => {
      await client.close();
      await server.close();
    });
    await server.connect(b);
    await client.connect(a);
    return client;
  };
  const client = await connect(true);
  const dispatch = async (name: string, input: unknown) =>
    client.callTool({ name: 'platform_tool_call', arguments: { name, input } });
  const reviewed = await dispatch('platform_applications_review', { id });
  assert.ok(!reviewed.isError);
  const summary = reviewed.structuredContent as Summary;
  assert.ok(summary.truncated && JSON.stringify(summary).length < 4096);
  assert.ok(!JSON.stringify(summary).includes(owner));
  assert.equal(summary.revision, applications.list().revision);
  assert.equal(summary.id, id);
  assert.equal(summary.available, true);
  assert.deepEqual(
    summary.prompts.filter((p) => p.customized).map((p) => p.key),
    [key],
  );
  assert.deepEqual(
    summary.prompts.filter((p) => p.removed).map((p) => p.key),
    ['chat-research.md'],
  );
  assert.equal(summary.prompts.find((p) => p.key === key)?.changed, true);
  const full = await connect(false);
  const details = await full.callTool({
    name: 'platform_applications_review',
    arguments: { id },
  });
  assert.ok(!details.isError);
  assert.equal((details.structuredContent as Summary).review, summary.review);
  const uri = uriFor(summary, key);
  const original = await installedPrompt(db, prompt);
  const response = await client.readResource({ uri });
  const module = JSON.parse((response.contents[0] as { text: string }).text);
  assert.equal(module.original, original);
  assert.ok(module.current.endsWith(owner));
  assert.equal(module.incoming, incoming.modules[key]);
  const removed = await client.readResource({
    uri: uriFor(summary, 'chat-research.md'),
  });
  assert.equal(
    JSON.parse((removed.contents[0] as { text: string }).text).incoming,
    null,
  );
  await assert.rejects(
    client.readResource({ uri: uriFor(summary, 'unknown.md') }),
  );
  // The full resource is still available, including the unchanged modules.
  const complete = await full.readResource({ uri: summary.resources[0] });
  assert.deepEqual(
    JSON.parse((complete.contents[0] as { text: string }).text),
    details.structuredContent,
  );

  const page = async (offset: number, version?: string) =>
    client.callTool({
      name: 'platform_resources_read',
      arguments: { uri, offset, version },
    });
  let offset: number | null = 0,
    version: string | undefined,
    text = '';
  while (offset !== null) {
    const result = await page(offset, version);
    assert.ok(!result.isError);
    const part = result.structuredContent as {
      content: string;
      version: string;
      nextOffset: number | null;
    };
    version ??= part.version;
    assert.equal(part.version, version);
    text += part.content;
    offset = part.nextOffset;
  }
  assert.ok(text.length > 24000);
  assert.deepEqual(JSON.parse(text), module);
  assert.ok((await page(0, '0'.repeat(64))).isError);

  // Inspect the actual tool output sent to the model, including its second request.
  const observed: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const step = observed.push(body.messages.at(-1).content);
    const action =
      step === 1
        ? {
            name: 'platform_tool_call',
            input: { name: 'platform_applications_review', input: { id } },
          }
        : step === 2
          ? { name: 'platform_resources_read', input: { uri, limit: 500 } }
          : null;
    const message = action
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call-' + step,
              type: 'function',
              function: {
                name: action.name,
                arguments: JSON.stringify(action.input),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'reviewed' };
    const base = { id: 'chat-' + step, model: 'fixture', created: 1 };
    const finish_reason = action ? 'tool_calls' : 'stop';
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason }],
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = action
      ? {
          role: 'assistant',
          tool_calls: [{ index: 0, ...message.tool_calls![0] }],
        }
      : message;
    for (const choice of [{ delta }, { delta: {}, finish_reason }])
      res.write(
        'data: ' +
          JSON.stringify({
            ...base,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, ...choice }],
          }) +
          '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise<void>((resolve) => model.close(() => resolve())));
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  await settings.update({
    endpoint: 'http://127.0.0.1:' + address.port + '/v1',
    model: 'fixture',
  });
  const agent = createUiAgentService({
    applications,
    settings,
    settingsStore,
    conversations: createConversationStore(db),
    tools,
    skillsRoot: defaultSkillsRoot,
  });
  const reply = await agent.chat({ message: '核对调研应用的本地修改' });
  assert.equal(reply.message, 'reviewed');
  assert.deepEqual(JSON.parse(observed[1]), summary);
  assert.equal(JSON.parse(observed[2]).content, text.slice(0, 500));

  const old = incoming.modules['research.md'];
  incoming.modules['research.md'] += '\nAnother change';
  assert.ok(
    (await page(0, version)).isError,
    'unrelated changed module must invalidate pinned review',
  );
  incoming.modules['research.md'] = old;
  const merged = incoming.modules[key] + '\n' + owner;
  const applied = await dispatch('platform_applications_upgrade', {
    id,
    revision: summary.revision,
    review: summary.review,
    merged: { [key]: merged },
  });
  assert.ok(!applied.isError);
  assert.equal(
    applications.list().items.find((item) => item.id === id)?.installedVersion,
    '9.0.0',
  );
  const active = await createGuidanceService(settingsStore).get(prompt);
  assert.ok(JSON.stringify(active).includes(owner));
  await assert.rejects(client.readResource({ uri }));
});
