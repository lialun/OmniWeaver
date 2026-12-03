import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLlmSettings } from '../src/ai/llm/settings.ts';

test('implicit connection tests follow the selected everyday model while explicit drafts keep their requested model', async () => {
  const values = new Map<string, string>();
  const models: string[] = [];
  const settings = createLlmSettings(
    {
      get: async (key) => values.get(key),
      set: async (key, value) => {
        if (value) values.set(key, value);
        else values.delete(key);
      },
    },
    {
      chat: async (request) => {
        models.push(request.model);
        return { content: 'OK', model: request.model };
      },
    },
  );
  const saved = await settings.manage({
    action: 'save',
    name: 'Source',
    endpoint: 'https://models.example/v1',
    model: 'source-default',
  });
  await settings.manage({
    action: 'routing',
    routing: {
      advancedProfileId: null,
      generalModel: 'selected-model',
      rules: [],
    },
  });
  assert.equal((await settings.getPrivate()).model, 'selected-model');
  await settings.test({ mode: 'basic' });
  await settings.test({ profileId: saved.savedProfileId, mode: 'basic' });
  await settings.test({
    profileId: saved.savedProfileId,
    model: 'explicit-draft',
    mode: 'basic',
  });
  await settings.manage({
    action: 'routing',
    routing: {
      advancedProfileId: null,
      generalModel: 'next-selected-model',
      rules: [],
    },
  });
  await settings.test({ mode: 'basic' });
  const sourceOnly = await settings.manage({
    action: 'save',
    name: 'Source without legacy model',
    endpoint: 'https://source.example/v1',
  });
  await settings.manage({
    action: 'routing',
    generalProfileId: sourceOnly.savedProfileId,
    routing: {
      advancedProfileId: null,
      generalModel: 'assigned-source-model',
      rules: [],
    },
  });
  await settings.test({ mode: 'basic' });
  assert.deepEqual(models, [
    'selected-model',
    'source-default',
    'explicit-draft',
    'next-selected-model',
    'assigned-source-model',
  ]);
});

test('copying a model profile reuses same-origin credentials without exposing them, activating or mutating the original', async () => {
  const values = new Map<string, string>();
  const settings = createLlmSettings(
    {
      get: async (key) => values.get(key),
      set: async (key, value) => {
        if (value) values.set(key, value);
        else values.delete(key);
      },
    },
    {
      chat: async () => {
        throw new Error('No model calls needed');
      },
    },
  );
  const original = await settings.manage({
    action: 'save',
    name: 'Existing connection',
    endpoint: 'https://models.example/v1',
    model: 'fixture-a',
    apiKey: 'fixture-secret',
    headers: JSON.stringify({ 'x-channel-key': 'fixture-header-secret' }),
    useProxy: true,
    contextTokens: 0,
  });
  const before = await settings.getPrivate(original.savedProfileId);
  const copy = await settings.manage({
    action: 'copy',
    id: original.savedProfileId,
    name: 'Research comparison',
    model: 'fixture-b',
  });
  assert.notEqual(copy.savedProfileId, original.savedProfileId);
  assert.equal(copy.llm.activeProfileId, original.savedProfileId);
  assert.deepEqual(await settings.getPrivate(original.savedProfileId), before);
  const next = await settings.getPrivate(copy.savedProfileId);
  assert.equal(next.endpoint, before.endpoint);
  assert.equal(next.apiKey, before.apiKey);
  assert.equal(next.headers, before.headers);
  assert.equal(next.useProxy, true);
  assert.equal(next.model, 'fixture-b');
  assert.equal(JSON.stringify(copy).includes('fixture-secret'), false);
  assert.equal(JSON.stringify(copy).includes('fixture-header-secret'), false);
  await assert.rejects(
    settings.manage({
      action: 'copy',
      id: original.savedProfileId,
      endpoint: 'https://other.example/v1',
    }),
    { code: 'INVALID_LLM_PROFILE' },
  );
  await assert.rejects(
    settings.manage({
      action: 'copy',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    }),
    { code: 'LLM_PROFILE_NOT_FOUND' },
  );
  assert.equal((await settings.get()).profiles.length, 2);
  for (let i = 2; i < 50; i++)
    await settings.manage({ action: 'copy', id: original.savedProfileId });
  await assert.rejects(
    settings.manage({ action: 'copy', id: original.savedProfileId }),
    { code: 'LLM_PROFILE_LIMIT' },
  );
  assert.equal((await settings.get()).activeProfileId, original.savedProfileId);
});

test('optional decision assignment has no implicit fallback and resolves independent model and reasoning defaults', async () => {
  const values = new Map<string,string>();
  const settings = createLlmSettings({get:async key=>values.get(key),set:async(key,value)=>{if(value)values.set(key,value);else values.delete(key);}}, {chat:async request=>({content:'OK',model:request.model})});
  const everyday = await settings.manage({action:'save',name:'Everyday',endpoint:'https://models.example/v1',model:'default'});
  await assert.rejects(settings.getPrivate(undefined,{purpose:'decision'}),{code:'LLM_NOT_CONFIGURED'});
  await assert.rejects(settings.manage({action:'rule',usage:'task:sample',selection:'decision'}),{code:'LLM_NOT_CONFIGURED'});
  await settings.manage({action:'routing',routing:{advancedProfileId:null,decisionProfileId:everyday.savedProfileId,decisionModel:'small',generalReasoning:'low',decisionReasoning:'none',rules:[]}});
  assert.equal((await settings.getPrivate()).reasoningEffort,'low');
  assert.equal((await settings.getPrivate(undefined,{purpose:'advanced'})).reasoningEffort,'low');
  const decision = await settings.getPrivate(undefined,{purpose:'decision'});
  assert.equal(decision.model,'small');assert.equal(decision.reasoningEffort,'none');
  await settings.manage({action:'rule',usage:'task:sample',selection:'decision'});
  assert.equal((await settings.getPrivate(undefined,{purpose:'advanced',usages:['task:sample']})).model,'small');
  await assert.rejects(settings.manage({action:'routing',routing:{advancedProfileId:null,rules:[{usage:'task:sample',selection:'decision'}]}}),{code:'INVALID_LLM_PROFILE'});
  await settings.manage({action:'routing',routing:{advancedProfileId:everyday.savedProfileId,advancedReasoning:'high',generalReasoning:'none',decisionProfileId:null,rules:[]}});
  assert.equal((await settings.getPrivate(undefined,{purpose:'advanced'})).reasoningEffort,'high');
  await assert.rejects(settings.getPrivate(undefined,{purpose:'decision'}),{code:'LLM_NOT_CONFIGURED'});
});
