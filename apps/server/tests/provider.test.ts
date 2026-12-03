import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelHeaders, sessionHeaders } from '../src/ai/llm/provider.ts';

const session = 'conv-1';

test('universal session headers are sent to every channel', () => {
  const expected = {
    session_id: session,
    'x-client-request-id': session,
    'x-session-affinity': session,
  };
  assert.deepEqual(sessionHeaders(session), expected);
  assert.deepEqual(
    channelHeaders('https://api.deepseek.com/v1', 'deepseek-chat', 'key', session),
    expected,
  );
  assert.deepEqual(
    channelHeaders('http://127.0.0.1:11434/v1', 'llama3', undefined, session),
    expected,
  );
  // Invalid URLs still get the universal headers instead of failing.
  assert.deepEqual(
    channelHeaders('not-a-url', 'model', 'key', session),
    expected,
  );
});

test('OpenCode hosts get the gateway session header', () => {
  for (const endpoint of [
    'https://opencode.ai/zen/go/v1',
    'https://opencode.ai/inference/go/openai/v1',
    'https://api.opencode.ai/v1',
  ])
    assert.equal(
      channelHeaders(endpoint, 'deepseek-v4.1-flash', 'key', session)[
        'x-opencode-session'
      ],
      session,
    );
  assert.equal(
    channelHeaders('https://example.com/opencode/v1', 'm', 'key', session)[
      'x-opencode-session'
    ],
    undefined,
  );
});

test('Kimi Coding hosts get the whitelisted user agent', () => {
  assert.equal(
    channelHeaders('https://api.kimi.com/coding/v1', 'kimi-for-coding', 'key', session)[
      'user-agent'
    ],
    'KimiCLI/1.5',
  );
  assert.equal(
    channelHeaders('https://api.moonshot.ai/v1', 'kimi-k2', 'key', session)[
      'user-agent'
    ],
    undefined,
  );
});

test('Grok affinity is scoped to xAI and OpenRouter Grok models', () => {
  assert.equal(
    channelHeaders('https://api.x.ai/v1', 'grok-4', 'key', session)[
      'x-grok-conv-id'
    ],
    session,
  );
  assert.equal(
    channelHeaders('https://openrouter.ai/api/v1', 'x-ai/grok-4', 'key', session)[
      'x-grok-conv-id'
    ],
    session,
  );
  assert.equal(
    channelHeaders('https://openrouter.ai/api/v1', 'xai/grok-4', 'key', session)[
      'x-grok-conv-id'
    ],
    session,
  );
  assert.equal(
    channelHeaders(
      'https://openrouter.ai/api/v1',
      'anthropic/claude-sonnet-4.5',
      'key',
      session,
    )['x-grok-conv-id'],
    undefined,
  );
});

test('Azure hosts get key auth in the api-key header', () => {
  for (const endpoint of [
    'https://my-resource.openai.azure.com/openai/v1',
    'https://my-resource.services.ai.azure.com/openai/v1',
    'https://my-resource.cognitiveservices.azure.com/openai/v1',
  ])
    assert.equal(
      channelHeaders(endpoint, 'gpt-5', 'azure-secret', session)['api-key'],
      'azure-secret',
    );
  // No key configured: do not send an empty api-key header.
  assert.equal(
    channelHeaders(
      'https://my-resource.openai.azure.com/openai/v1',
      'gpt-5',
      undefined,
      session,
    )['api-key'],
    undefined,
  );
  assert.equal(
    channelHeaders('https://api.openai.com/v1', 'gpt-5', 'key', session)[
      'api-key'
    ],
    undefined,
  );
});

test('SDK adapters serialize assigned reasoning for both protocols and omit model defaults', async () => {
  const {sessionModel} = await import('../src/ai/llm/provider.ts');
  for (const protocol of ['chat-completions','responses'] as const) for (const effort of ['auto','none','high'] as const) {
    let body: Record<string,unknown> | undefined;
    const model = sessionModel({endpoint:'https://models.example/v1',model:'fixture',protocol,reasoningEffort:effort},'reasoning-fixture',async (_url,init)=>{
      body=JSON.parse(String(init?.body));throw new Error('Captured request');
    });
    await assert.rejects(Promise.resolve(model.doGenerate({prompt:[{role:'user',content:[{type:'text',text:'Fixture'}]}]}))); 
    assert.ok(body);
    if (protocol==='responses') assert.equal((body.reasoning as {effort?:string}|undefined)?.effort,effort==='auto'?undefined:effort);
    else assert.equal(body.reasoning_effort,effort==='auto'?undefined:effort);
  }
});
