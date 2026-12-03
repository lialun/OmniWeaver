import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLlmSettings, type ModelRequest } from '../src/ai/llm/settings.ts';

test('routing persists owner assignments, resolves extensible scopes and protects referenced profiles', async () => {
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: string | null) => {
      if (value === null) values.delete(key); else values.set(key, value);
    },
  };
  const client = { chat: async () => { throw new Error('routing must not call a model'); } };
  const settings = createLlmSettings(store, client);
  await settings.update({ enabled: true, endpoint: 'https://model.example/v1', model: 'everyday' });
  const general = (await settings.get()).activeProfileId!;
  assert.equal((await settings.getPrivate(undefined, { purpose: 'advanced' })).model, 'everyday');
  const advanced = (await settings.manage({ action: 'copy', id: general, model: 'advanced' })).savedProfileId!;
  const routing = { advancedProfileId: advanced, rules: [
    { usage: 'novel.semantic.use', selection: 'advanced' },
    { usage: 'task:fixture', selection: 'general' },
    { usage: 'task:fixture:node:review', selection: advanced },
  ] };
  await settings.manage({ action: 'routing', generalProfileId: general, routing });
  const reopened = createLlmSettings(store, client);
  assert.deepEqual((await reopened.get()).routing, routing);
  assert.equal((await reopened.getPrivate()).model, 'everyday');
  assert.equal((await reopened.getPrivate(undefined, { purpose: 'advanced' })).model, 'advanced');
  assert.equal((await reopened.getPrivate(undefined, { usages: ['novel.semantic.use'] })).model, 'advanced');
  assert.equal((await reopened.getPrivate(undefined, { purpose: 'advanced', usages: ['task:fixture', 'novel.semantic.use'] })).model, 'everyday');
  assert.equal((await reopened.getPrivate(undefined, { usages: ['task:fixture:node:review', 'task:fixture'] })).model, 'advanced');
  assert.equal((await reopened.getPrivate(general, { purpose: 'advanced', usages: ['novel.semantic.use'] })).model, 'everyday');
  assert.equal((await reopened.getPrivate(undefined, { usages: ['unknown-future-use'] })).model, 'everyday');
  await assert.rejects(reopened.manage({ action: 'delete', id: advanced }), { code: 'LLM_PROFILE_IN_USE' });
  for (const invalid of [
    { ...routing, advancedProfileId: randomUUID() },
    { ...routing, rules: [{ usage: 'x', selection: randomUUID() }] },
    { ...routing, rules: [{ usage: 'x', selection: 'general' }, { usage: 'x', selection: 'advanced' }] },
    { ...routing, rules: [{ usage: 'raw input/secret', selection: 'general' }] },
  ]) {
    await assert.rejects(reopened.manage({ action: 'routing', routing: invalid }));
    assert.deepEqual((await reopened.get()).routing, routing);
  }
  await reopened.manage({ action: 'routing', routing: { advancedProfileId: null, rules: [] } });
  await reopened.manage({ action: 'delete', id: advanced });
  assert.equal((await reopened.getPrivate(undefined, { purpose: 'advanced' })).model, 'everyday');
});


test('internal AI and MCP read and persist the same routing contract without exposing credentials', async () => {
  const { createPlatformTools } = await import('../src/ai/tools/index.ts');
  const { createOmniMcpServer } = await import('../src/ai/mcp/server.ts');
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: string | null | undefined) => {
      if (value == null) values.delete(key); else values.set(key, value);
    },
  };
  const settings = createLlmSettings(store, { chat: async () => { throw new Error('no model needed'); } });
  await settings.update({ endpoint: 'https://model.example/v1', model: 'everyday', apiKey: 'private-fixture-key' });
  const general = (await settings.get()).activeProfileId!;
  const advanced = (await settings.manage({ action: 'copy', id: general, model: 'advanced' })).savedProfileId!;
  const services = { settings: store, llmSettings: settings } as import('../src/ai/tools/index.ts').PlatformServices;
  const tools = createPlatformTools(services);
  const server = createOmniMcpServer(services, tools);
  const client = new Client({ name: 'routing-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const routing = { advancedProfileId: advanced, rules: [{ usage: 'custom.translation', selection: 'advanced' }] };
    const saved = await client.callTool({ name: 'settings_llm_profiles', arguments: { operation: { action: 'routing', generalProfileId: general, routing } } });
    assert.equal(saved.isError, undefined);
    const internal = await tools.invoke('settings_get', {}) as { llm: { routing: unknown } };
    assert.deepEqual(internal.llm.routing, routing);
    assert.equal(JSON.stringify(saved).includes('private-fixture-key'), false);
    await tools.invoke('settings_llm_profiles', { operation: { action: 'routing', routing: { advancedProfileId: null, rules: [] } } });
    const read = await client.callTool({ name: 'settings_get', arguments: {} });
    assert.deepEqual((read.structuredContent as { llm: { routing: unknown } }).llm.routing, { advancedProfileId: null, rules: [] });
    const invalid = await client.callTool({ name: 'settings_llm_profiles', arguments: { operation: { action: 'routing', routing: { advancedProfileId: randomUUID(), rules: [] } } } });
    assert.equal(invalid.isError, true);
    assert.equal((await settings.get()).routing.advancedProfileId, null);
  } finally {
    await client.close();
    await server.close();
  }
});

test('one provider connection serves different purpose models and credential rotation without copied profiles', async () => {
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: string | null | undefined) => {
      if (value == null) values.delete(key); else values.set(key, value);
    },
  };
  const settings = createLlmSettings(store, { chat: async () => { throw new Error('no model call'); } }, async () => 'http://proxy.example');
  const profile = (await settings.manage({ action: 'save', endpoint: 'https://models.example/v1', model: 'saved-default', apiKey: 'initial-key', protocol: 'responses', contextTokens: 64000, useProxy: true })).savedProfileId!;
  const routing = { advancedProfileId: profile, generalModel: 'small-model', advancedModel: 'reasoning-model', rules: [{ usage: 'translation', selection: 'advanced' }] };
  await settings.manage({ action: 'routing', generalProfileId: profile, routing });
  assert.equal((await settings.get()).profiles.length, 1);
  assert.equal((await settings.get()).model, 'small-model');
  assert.equal((await settings.get()).contextTokens, 0);
  assert.equal((await settings.get()).profiles[0].model, 'saved-default');
  for (const [request, expected] of [
    [{ purpose: 'general' as const }, 'small-model'],
    [{ purpose: 'advanced' as const }, 'reasoning-model'],
    [{ usages: ['translation'] }, 'reasoning-model'],
  ] satisfies Array<[ModelRequest, string]>) {
    const connection = await settings.getPrivate(undefined, request);
    assert.equal(connection.model, expected);
    assert.equal(connection.apiKey, 'initial-key');
    assert.equal(connection.protocol, 'responses');
    assert.equal(connection.proxyUrl, 'http://proxy.example');
    assert.equal(connection.contextTokens, 0);
  }
  assert.equal((await settings.getPrivate(profile, { purpose: 'advanced' })).model, 'saved-default');
  assert.equal((await settings.getPrivate(profile)).contextTokens, 64000);
  await settings.manage({ action: 'save', id: profile, apiKey: 'rotated-key' });
  assert.equal((await settings.getPrivate()).apiKey, 'rotated-key');
  assert.equal((await settings.getPrivate(undefined, { purpose: 'advanced' })).apiKey, 'rotated-key');
  assert.equal(JSON.stringify(await settings.get()).includes('rotated-key'), false);
  await assert.rejects(settings.manage({ action: 'routing', routing: { ...routing, advancedProfileId: null } }), { code: 'INVALID_LLM_PROFILE' });
  assert.deepEqual((await settings.get()).routing, routing);
  await settings.manage({ action: 'routing', routing: { advancedProfileId: null, generalModel: 'small-model', rules: [] } });
  assert.equal((await settings.getPrivate(undefined, { purpose: 'advanced' })).model, 'small-model');
  await settings.manage({ action: 'activate', id: profile });
  assert.equal((await settings.getPrivate()).model, 'saved-default');
  const replacement = (await settings.manage({ action: 'save', endpoint: 'https://other.example/v1', model: 'replacement-default' })).savedProfileId!;
  await settings.manage({ action: 'routing', routing: { advancedProfileId: null, generalModel: 'small-model', rules: [] } });
  await settings.manage({ action: 'delete', id: profile, replacementId: replacement });
  assert.equal((await settings.getPrivate()).model, 'replacement-default');
  assert.equal((await settings.get()).routing.generalModel, undefined);
});

test('provider-only profiles save without selecting or probing a model and become runnable after assignment', async () => {
  const values = new Map<string, string>();
  const settings = createLlmSettings({
    get: async key => values.get(key),
    set: async (key, value) => { if (value == null) values.delete(key); else values.set(key, value); },
  }, { chat: async () => { throw new Error('saving a provider must not generate'); } });
  const saved = await settings.manage({ action: 'save', name: 'Provider', endpoint: 'https://model.example/v1', apiKey: 'fixture-key' });
  const id = saved.savedProfileId!;
  assert.equal(saved.llm.profiles[0].model, '');
  assert.equal((await settings.getPrivate()).model, '');
  await assert.rejects(settings.manage({ action: 'routing', generalProfileId: id, routing: { advancedProfileId: null, rules: [] } }), { code: 'LLM_NOT_CONFIGURED' });
  await settings.manage({ action: 'routing', generalProfileId: id, routing: { advancedProfileId: id, generalModel: 'small', advancedModel: 'strong', rules: [] } });
  await settings.update({ enabled: true });
  assert.equal((await settings.getPrivate()).model, 'small');
  assert.equal((await settings.getPrivate(undefined, { purpose: 'advanced' })).model, 'strong');
  await settings.manage({ action: 'save', id, name: 'Renamed' });
  assert.equal((await settings.getPrivate()).model, 'small');
});

test('owner task scope overrides workflow pins and atomic rule edits preserve other preferences', async () => {
  const values = new Map<string, string>();
  const settings = createLlmSettings({get: async key => values.get(key), set: async (key,value) => { if(value)values.set(key,value); else values.delete(key); }}, {chat: async()=>{ throw new Error('no generation'); }});
  const base=(await settings.manage({action:'save',endpoint:'https://fixture.example/v1',model:'small'})).savedProfileId!;
  const strong=(await settings.manage({action:'copy',id:base,model:'strong'})).savedProfileId!;
  await settings.manage({action:'routing',routing:{advancedProfileId:strong,rules:[{usage:'translation',selection:'general'}]}});
  await settings.manage({action:'rule',usage:'task:fixture',selection:'advanced'});
  assert.equal((await settings.getPrivate(base,{usages:['task:fixture','translation']})).model,'strong');
  assert.equal((await settings.getPrivate(base,{usages:['translation']})).model,'small');
  await settings.manage({action:'rule',usage:'task:fixture',selection:null});
  assert.deepEqual((await settings.get()).routing.rules,[{usage:'translation',selection:'general'}]);
});
