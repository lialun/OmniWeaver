import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlmClient, type LlmMessage } from '../src/ai/llm/client.ts';
import { proposeRepair } from '../applications/repair/host/agent.ts';
import { createPlatformTools, type PlatformServices } from '../src/ai/tools/index.ts';

const markup = '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="sources_delete"></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
const tools = [{ type: 'function' as const, function: { name: 'sources_get', description: 'Read fixture', parameters: { type: 'object' } } }];
const result = (message: unknown) => new Response(JSON.stringify({ model: 'fixture', choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 2 } }), { headers: { 'content-type': 'application/json' } });

test('raw model calls correct leaked markup through the native channel and account for both requests', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const client = createLlmClient({ fetch: async (_url, init) => {
    const body = JSON.parse(String(init?.body)); requests.push(body);
    if (requests.length === 1) return result({ content: markup });
    assert.equal(body.tool_choice, 'required');
    assert.doesNotMatch(JSON.stringify(body.messages), /DSML/);
    return result({ content: '', tool_calls: [{ id: 'read', type: 'function', function: { name: 'sources_get', arguments: '{"id":"fixture"}' } }] });
  } });
  const response = await client.chat({ endpoint: 'https://model.example', model: 'fixture', tools, messages: [{ role: 'user', content: 'Read the fixture, without writes.' }] });
  assert.equal(response.toolCalls?.[0]?.function.name, 'sources_get');
  assert.deepEqual(response.usage, { inputTokens: 20, outputTokens: 4 });
  assert.equal(requests.length, 2);
});

test('raw model calls reject mixed or uncorrectable protocols without executing reply text', async () => {
  for (const mixed of [false, true]) {
    let requests = 0;
    const client = createLlmClient({ fetch: async () => {
      requests++;
      return result({ content: markup, ...(mixed ? { tool_calls: [{ id: 'ambiguous', type: 'function', function: { name: 'sources_get', arguments: '{}' } }] } : {}) });
    } });
    await assert.rejects(client.chat({ endpoint: 'https://model.example', model: 'fixture', tools, messages: [] }), { code: 'LLM_TOOL_PROTOCOL_ERROR' });
    assert.equal(requests, mixed ? 1 : 2);
  }
});

test('repair carries provider continuation state across tool turns without publishing it as evidence', async () => {
  let requests = 0;
  const privateState = 'opaque-fixture-continuation';
  const client = createLlmClient({ fetch: async (_url, init) => {
    const body = JSON.parse(String(init?.body)); requests++;
    if (requests === 1) return result({ content: 'Reading fixture.', reasoning_content: privateState, tool_calls: [{ id: 'read', type: 'function', function: { name: 'sources_get', arguments: '{"id":"target"}' } }] });
    assert.equal(body.messages.find((m: LlmMessage) => m.role === 'assistant').reasoning_content, privateState);
    return result({ content: '{"outcome":"needs_user","diagnosis":"Upstream authorization is required."}' });
  } });
  const registry = createPlatformTools({} as PlatformServices);
  registry.invoke = async () => ({ id: 'target' });
  const events: unknown[] = [];
  const response = await proposeRepair({ llm: client, settings: { endpoint: 'https://model.example', model: 'fixture', enabled: true, autoRepair: true, hasApiKey: false, contextTokens: 0, headers: '', timeoutSeconds: 30 }, sourceId: 'target', repairId: 'fixture', messages: [], tools: registry, deadline: Date.now() + 30_000, onProgress: async event => { events.push(event); } });
  assert.equal(response.result.outcome, 'needs_user');
  assert.doesNotMatch(JSON.stringify(events), new RegExp(privateState));
  assert.equal(requests, 2);
});
