import {fixturePolicy} from './helpers.ts';
import { createRepairService } from './repair-fixture.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createCollectorEngine, sourceAdapterKeys } from '@omniweaver/collector-engine';
import { ExecutionError } from '@omniweaver/runtime';
import { createLockManager } from '../src/persistence/locks.ts';
import { createApiServer } from '../src/http/server.ts';
import { createLlmClient } from '../src/ai/llm/client.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createRepairStore } from '../src/persistence/repair-store.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { createRepairTranscript } from '../src/ai/repair-transcript.ts';
import {
  failureCodeOf,
  isRepairableFailure,
} from '../applications/repair/host/lifecycle.ts';
import { setup } from './helpers.ts';
import { createNetworkDiagnostics } from '../src/repair/network-diagnostics.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const token = 'test-only-token-not-for-real-deployment';

// Existing lifecycle fixtures isolate authoring from the independent code review.
// Dedicated tests below exercise the production review gate with real requests.
function createRepairFixture(options: Parameters<typeof createRepairService>[0]) {
  const author = options.llm;
  return createRepairService({...options,llm:{chat:async request =>
    request.tools?.some(tool=>tool.function.name==='record_collector_review')
      ? {model:'review-fixture',content:JSON.stringify({verdict:'pass',reason:'Fixture isolates the repair lifecycle.'})}
      : author.chat(request)}});
}

for (const verdict of ['fail', 'unknown', 'pass', 'invalid'] as const) test(`independent repair review gates saving after preview: ${verdict}`, async t => {
  const app=await setup();t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'Media fidelity',type:'custom',url:'https://publisher.example/',code:initialCode,enabled:false,intervalSeconds:600});
  await addRun(app,source.id,'failed','SOURCE_MEDIA_INCOMPLETE: required picture returned 400',1);
  let authors=0,reviews=0;const llm={chat:async(request:import('../src/ai/llm/client.ts').LlmChatRequest)=>{
    if(request.tools?.some(tool=>tool.function.name==='record_collector_review')){
      reviews++;assert.equal(request.toolChoice,'required');assert.equal(request.tools.length,1);
      const input=JSON.parse(request.messages[1]!.content);assert.equal(input.definition.code,repairedCode);
      assert.match(input.objective,/required|必需/);assert.match(request.messages[0]!.content,/source|Source/);
      assert.match(input.objective, /Host preview observations[\s\S]*"itemCount":1/);
      assert.ok(!request.messages.some(m=>m.content.includes('author-private-context')),'review must be independent');
      return {model:'fixture',content:JSON.stringify({verdict,reason:verdict==='pass'?'Required media preserved.':'Candidate drops required body images instead of fixing their download.'})};
    }
    if(authors++===0)return {model:'fixture',content:JSON.stringify({outcome:'candidate',code:repairedCode,diagnosis:'author-private-context'})};
    assert.match(JSON.stringify(request.messages),/REPAIR_REVIEW_REJECTED/);
    return {model:'fixture',content:JSON.stringify({outcome:'unfixable',diagnosis:'Cannot preserve the required body images with the current evidence.'})};
  }};
  const settings=createLlmSettings(app.settingsStore,llm);await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture'});
  const conversations=createConversationStore(app.db);const repair=createRepairService({engine:app.engine,store:createRepairStore(app.db),settings,llm,conversations});t.after(()=>repair.close());
  const result=await repair.repair(source.id);assert.equal(reviews,verdict==='invalid'?2:1);assert.equal(result.status,verdict==='pass'?'succeeded':verdict==='invalid'?'failed':'unfixable');
  if(verdict==='invalid'){assert.equal(authors,1);assert.match(result.diagnosis??'',/REPAIR_REVIEW_UNAVAILABLE/);}
  assert.equal(result.committed,verdict==='pass');assert.equal((await app.engine.store.getSource(source.id))?.code,verdict==='pass'?repairedCode:initialCode);
  const history=JSON.stringify(await conversations.get(result.conversationId!,100,0));assert.match(history,/repair_candidate_review/);
  assert.match(history,verdict==='pass'?/output-available/:verdict==='invalid'?/REPAIR_REVIEW_INVALID/:/REPAIR_REVIEW_REJECTED/);
});


test('repair admission reserves capacity before creating conversations, including concurrent starts', async t => {
  const app=await setup();t.after(()=>app.db.close());
  const sources=await Promise.all(Array.from({length:5},(_,i)=>app.engine.saveSource({name:'Admission '+i,type:'custom',url:'https://example.com/',code:initialCode,enabled:false,intervalSeconds:600})));
  for(const s of sources)await addRun(app,s.id,'failed','SOURCE_SCHEMA_CHANGED',1);
  const llm={chat:async(request:import('../src/ai/llm/client.ts').LlmChatRequest)=>new Promise<never>((_,reject)=>request.signal!.addEventListener('abort',()=>reject(Error('stopped')),{once:true}))};
  const settings=createLlmSettings(app.settingsStore,llm);await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture'});
  const conversations=createConversationStore(app.db);const repair=createRepairFixture({engine:app.engine,store:createRepairStore(app.db),settings,llm,conversations});t.after(()=>repair.close());
  const started=await Promise.allSettled(sources.map(s=>repair.start(s.id)));
  assert.equal(started.filter(x=>x.status==='fulfilled').length,2);
  assert.equal((await conversations.list({limit:20,offset:0})).length,2);
  for(const r of started)if(r.status==='rejected')assert.equal(r.reason.code,'REPAIR_LIMIT');
  await repair.close();
});

for (const stage of ['settings', 'conversation'] as const)
  test(`repair close drains ${stage} preparation without admitting late model work`, async (t) => {
    const app = await setup();
    t.after(() => app.db.close());
    const source = await app.engine.saveSource({
      name: 'Closing repair',
      type: 'custom',
      url: 'https://example.com/',
      code: initialCode,
      enabled: false,
      intervalSeconds: 600,
    });
    await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
    let calls = 0;
    const llm = {
      chat: async (
        request: import('../src/ai/llm/client.ts').LlmChatRequest,
      ) => {
        calls++;
        return new Promise<never>((_resolve, reject) =>
          request.signal!.addEventListener(
            'abort',
            () => reject(Error('stopped')),
            { once: true },
          ),
        );
      },
    };
    const settings = createLlmSettings(app.settingsStore, llm);
    await settings.update({
      enabled: true,
      endpoint: 'https://model.example',
      model: 'fixture',
      apiKey: 'fixture',
    });
    const conversations = createConversationStore(app.db);
    const locks = createLockManager();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    const repair = createRepairFixture({
      engine: app.engine,
      store: createRepairStore(app.db),
      llm,
      locks,
      settings: {
        ...settings,
        getPrivate: async (...args) => {
          if (stage === 'settings') {
            entered.resolve();
            await gate.promise;
          }
          return settings.getPrivate(...args);
        },
      },
      conversations: {
        ...conversations,
        create: async (input) => {
          const saved = await conversations.create(input);
          if (stage === 'conversation') {
            entered.resolve();
            await gate.promise;
          }
          return saved;
        },
      },
    });
    t.after(() => repair.close());
    const starting = Promise.allSettled([repair.start(source.id)]);
    await entered.promise;
    let closed = false;
    const closing = repair.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const closedBeforePreparation = closed;
    gate.resolve();
    const [result] = await starting;
    await closing;
    assert.equal(
      closedBeforePreparation,
      false,
      'close returned before preparation drained',
    );
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected')
      assert.equal(result.reason.code, 'SERVICE_RESTARTED');
    assert.equal(calls, 0);
    const chats = await conversations.list({ limit: 20, offset: 0 });
    assert.ok(chats.every((chat) => chat.status !== 'running'));
    if (stage === 'conversation') {
      assert.equal(chats.length, 1);
      assert.match(
        JSON.stringify(await conversations.get(chats[0]!.id, 100, 0)),
        /SERVICE_RESTARTED/,
      );
    }
    const lock = locks.acquire(`source:${source.id}`, 'repair');
    lock.release();
  });

test('automatic repair does not create per-source records for an unconfigured model', async t => {
  const app = await setup();
  t.after(() => app.db.close());
  const llm = { chat: async () => { throw Error('an unconfigured model must not be called'); } };
  const settings = createLlmSettings(app.settingsStore, llm);
  const configured = await settings.update({ enabled: true, autoRepair: true, endpoint: 'https://models.example', model: 'fixture', apiKey: 'fixture' });
  await settings.manage({ action: 'save', id: configured.activeProfileId!, endpoint: 'https://models.example', model: '' });
  const conversations = createConversationStore(app.db);
  const repair = createRepairFixture({ engine: app.engine, store: createRepairStore(app.db), settings, llm, conversations });
  t.after(() => repair.close());
  const sources = await Promise.all(['first', 'second'].map(name => app.engine.saveSource({
    name, url: 'https://publisher.example', type: 'custom', code: initialCode, enabled: true,
  })));
  for (const source of sources) {
    await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 245);
    await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
  }
  await Promise.all(sources.map(source => repair.maybeRepair(source.id)));
  for (const source of sources) {
    assert.equal((await repair.list(source.id)).length, 0);
    await assert.rejects(repair.start(source.id), { code: 'LLM_NOT_CONFIGURED' });
  }
  assert.equal((await conversations.list({ limit: 20, offset: 0 })).length, 0);
});

for (const automatic of [false, true]) {
  for (const headers of ['', '{"x-fixture-token":"fixture-credential"}']) {
    test(`repair accepts a model without an API key: automatic=${automatic}, customHeaders=${Boolean(headers)}`, async (t) => {
      const app = await setup();
      t.after(() => app.db.close());
      const source = await app.engine.saveSource({
        name: 'Keyless model repair', url: 'https://publisher.example',
        type: 'custom', code: initialCode, enabled: true,
      });
      await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 245);
      await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
      let calls = 0;
      const llm = {
        chat: async (request: import('../src/ai/llm/client.ts').LlmChatRequest) => {
          calls++;
          assert.equal(request.apiKey, undefined);
          assert.equal(request.headers, headers);
          assert.equal(request.model, 'advanced-fixture');
          return {
            model: request.model,
            content: JSON.stringify({ outcome: 'unfixable', diagnosis: 'Fixture diagnosis completed.' }),
          };
        },
      };
      const settings = createLlmSettings(app.settingsStore, llm);
      const configured = await settings.update({
        enabled: true, autoRepair: true, endpoint: 'https://models.example',
        model: 'general-fixture', headers,
      });
      await settings.manage({
        action: 'routing',
        routing: { advancedProfileId: configured.activeProfileId!, advancedModel: 'advanced-fixture', rules: [] },
      });
      const locks = createLockManager();
      const repair = createRepairService({ engine: app.engine, store: createRepairStore(app.db), settings, llm, locks });
      t.after(() => repair.close());
      if (automatic) {
        const [current, stale] = await app.engine.store.listRuns(source.id, 2);
        await repair.maybeRepair(source.id, stale.id);
        assert.equal(locks.has('source:' + source.id), false);
        assert.deepEqual(await repair.list(source.id), []);
        assert.equal(calls, 0);
        await repair.maybeRepair(source.id, current.id);
      } else await repair.start(source.id);
      let result;
      for (let attempt = 0; attempt < 200; attempt++) {
        [result] = await repair.list(source.id);
        if (result && result.status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(result?.status, 'unfixable');
      assert.equal(result?.committed, false);
      assert.equal(calls, 1);
      assert.equal((await app.engine.store.getSource(source.id))?.code, initialCode);
    });
  }
}

for(const recovered of [true,false])test(`platform preparation failure completes diagnosis without model or code changes; recovered=${recovered}`,async t=>{
  const app=await setup();t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'Platform failure',type:'custom',url:'https://example.com/',code:initialCode,enabled:false,intervalSeconds:600});
  await addRun(app, source.id, 'failed', 'HTTP_STATUS_401: Required article image was rejected', 1);
  await addRun(app,source.id,'failed','SANDBOX_PREPARATION_FAILED: stage=artifact',0);
  let modelCalls=0;const llm={chat:async()=>{modelCalls++;throw Error('must not call model');}};
  const settings=createLlmSettings(app.settingsStore,llm);await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture'});
  const conversations=createConversationStore(app.db);
  const repair=createRepairFixture({engine:recovered?app.engine:{...app.engine,runSource:async id=>{
    await addRun(app,id,'failed','SANDBOX_PREPARATION_FAILED: stage=artifact',0);return (await app.engine.store.listRuns(id,1))[0]!;
  }},store:createRepairStore(app.db),settings,llm,conversations});t.after(()=>repair.close());
  const result=await repair.repair(source.id);
  assert.equal(result.status,recovered?'no_change':'maintenance');assert.equal(result.committed,false);assert.ok(result.runId);assert.equal(modelCalls,0);
  assert.equal((await app.engine.store.getSource(source.id))?.code,initialCode);
  const transcript = await conversations.get(result.conversationId!,100,0);
  assert.equal(transcript?.status,'completed');
  if (!recovered) {
    assert.match(result.report?.summary ?? '', /准备采集依赖失败.*未开始运行/);
    assert.match(result.diagnosis ?? '', /本次复跑未能验证它是否仍存在[\s\S]+HTTP_STATUS_401/);
    assert.doesNotMatch(JSON.stringify(transcript), /SANDBOX_PREPARATION_FAILED: SANDBOX_PREPARATION_FAILED/);
  }
});

test('repair transcripts retain the public failure detail and replace the pending tool call', async t => {
  const app = await setup();
  t.after(() => app.db.close());
  const conversations = createConversationStore(app.db);
  const conversation = await conversations.create({ kind: 'auto_repair', title: 'Diagnostic preview' });
  const transcript = createRepairTranscript(conversations, conversation.id);
  const event = { id: 'preview-1', name: 'sources_preview', input: { id: 'selected-source' } };
  await transcript.tool({ type: 'tool-start', ...event });
  await transcript.tool({ type: 'tool-result', ...event, output: {
    error: 'SOURCE_MEDIA_INCOMPLETE',
    message: '图片归档失败：https://media.example/missing.png（HTTP 404）',
  } });
  const history = await conversations.get(conversation.id, 100, 0);
  assert.ok(history);
  const saved = JSON.stringify(history);
  assert.match(saved, /SOURCE_MEDIA_INCOMPLETE: 图片归档失败：https:\/\/media\.example\/missing\.png（HTTP 404）/);
  assert.match(saved, /output-error/);
  assert.doesNotMatch(saved, /input-available/);
  assert.equal((saved.match(/"toolCallId":"preview-1"/g) ?? []).length, 1);
});

test('repeated length exhaustion reports model output capacity instead of a site or connection outage', async t => {
  const app=await setup();t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'Truncated diagnosis',type:'custom',url:'https://example.com/',code:initialCode,enabled:false,intervalSeconds:600});
  await addRun(app,source.id,'failed','SOURCE_SCHEMA_CHANGED',1);
  const budgets:Array<number|undefined>=[];const llm={chat:async(request:import('../src/ai/llm/client.ts').LlmChatRequest)=>{budgets.push(request.maxTokens);return {model:'fixture',content:'',finishReason:'length' as const};}};
  const settings=createLlmSettings(app.settingsStore,llm);await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture'});
  const repair=createRepairFixture({engine:app.engine,store:createRepairStore(app.db),settings,llm});t.after(()=>repair.close());
  const result=await repair.repair(source.id);assert.equal(result.status,'failed');assert.equal(result.committed,false);
  assert.deepEqual(budgets,[undefined,16384,16384]);assert.match(result.diagnosis??'',/耗尽单次输出预算/);assert.match(result.diagnosis??'',/输出、推理用量/);assert.doesNotMatch(result.diagnosis??'',/测试当前模型连接/);
  assert.equal((await app.engine.store.getSource(source.id))?.code,initialCode);
});

test('an imported adapter update releases the old automatic blocker and verifies collection even with no model selected', async t => {
  const app = await setup(); t.after(() => app.db.close());
  const adapter = {name: 'Fixture', description: '', code: 'export async function readFixture(){return [{externalId:"stable-item",title:"Current result"}];}'};
  await app.engine.store.savePlatformAdapter('fixture-feed', adapter);
  const source = await app.engine.saveSource({name:'Shared update', type:'custom', url:'https://example.com/', enabled:false, intervalSeconds:600,
    code:"import {readFixture} from '@omniweaver/adapters/fixture-feed';export default async function collect(){return readFixture();}"});
  await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 245);
  await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
  const store = createRepairStore(app.db);
  await store.finish({id:randomUUID(),sourceId:source.id,status:'maintenance',failureCode:'SOURCE_SCHEMA_CHANGED',failureMessage:'old failure',diagnosis:'Shared protocol needs maintenance',model:'fixture',committed:false,trigger:'auto'});
  // Place the prior diagnosis before the adapter update, independently of clock resolution.
  await app.db.query("UPDATE source_repairs SET created_at=now()-interval '30 seconds',finished_at=now()-interval '30 seconds' WHERE source_id=$1",[source.id]);
  await app.engine.store.savePlatformAdapter('fixture-feed', {...adapter, code:adapter.code+'\n// corrected protocol'});
  let calls=0;const llm={chat:async()=>{calls++;throw Error('historical evidence must not reach model');}};
  const settings=createLlmSettings(app.settingsStore,llm);
  const configured = await settings.update({enabled:true,autoRepair:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture'});
  await settings.manage({action:'save',id:configured.activeProfileId!,endpoint:'https://model.example',model:''});
  const conversations=createConversationStore(app.db);
  const repair=createRepairFixture({engine:app.engine,store,settings,llm,conversations});t.after(()=>repair.close());
  await repair.maybeRepair(source.id);
  let result;
  for(let i=0;i<100;i++){result=(await store.list(source.id,10)).find(r=>r.status==='no_change');if(result)break;await new Promise(resolve=>setTimeout(resolve,20));}
  assert.ok(result, JSON.stringify(await store.list(source.id,10)));assert.equal(calls,0);assert.equal(result.committed,false);assert.ok(result.runId);
  const items=await app.engine.store.listItems(source.id,10,0);assert.equal(items[0]?.externalId,'stable-item');assert.equal(items[0]?.runId,result.runId);
  const history=await conversations.get(result.conversationId!,100,0);assert.equal(history?.status,'completed');
  const saved=JSON.stringify(history);assert.match(saved,/sources_run/);assert.match(saved,/output-available/);assert.match(saved,/"itemCount":1/);
});

for (const scenario of ['publish', 'peer_compile', 'peer_preview', 'formal_failure', 'concurrent_edit', 'out_of_scope'] as const)
  test(`automatic shared adapter repair: ${scenario}`, async t => {
    const app = await setup();
    t.after(() => app.db.close());
    const key = 'fixture-shared-feed';
    const original = {
      name: 'Shared feed fixture', description: 'Fixture for two bindings',
      code: `import type { CollectorContext } from '@omniweaver/collector-sdk';
export async function affected(ctx: CollectorContext) {
  ctx.fail('SOURCE_SCHEMA_CHANGED', 'The old response field disappeared');
  return [];
}
export async function healthy() {
  return [{ externalId: 'healthy-row', content: 'Peer data stays intact.' }];
}`,
    };
    await app.engine.store.savePlatformAdapter(key, original);
    const createBinding = (name: string, method: string) => app.engine.saveSource({
      name, type: 'custom', url: 'https://example.com/feed', enabled: true, intervalSeconds: 600,
      code: `import type { CollectorContext } from '@omniweaver/collector-sdk';
import { ${method} } from '@omniweaver/adapters/${key}';
export default async function collect(ctx: CollectorContext) { return ${method}(${method === 'affected' ? 'ctx' : ''}); }`,
    });
    const target = await createBinding('Failing binding', 'affected');
    const peer = await createBinding('Healthy binding', 'healthy');
    await app.engine.runSource(peer.id);
    await addRun(app, target.id, 'failed', 'SOURCE_SCHEMA_CHANGED: old field', 260);
    await addRun(app, target.id, 'failed', 'SOURCE_SCHEMA_CHANGED: old field', 5);
    const oldFailure = "ctx.fail('SOURCE_SCHEMA_CHANGED', 'The old response field disappeared');\n  return [];";
    const fix = "return [{ externalId: 'recovered-row', content: 'Full body from the new field.' }];";
    const edits = [{oldText: oldFailure, newText: scenario === 'formal_failure'
      ? "if (ctx.mode === 'run') ctx.fail('SOURCE_SCHEMA_CHANGED', 'Live run still fails');\n  " + fix : fix}];
    if (scenario === 'peer_compile')
      edits.push({oldText: 'export async function healthy()', newText: 'async function healthy()'});
    if (scenario === 'peer_preview')
      edits.push({oldText: "return [{ externalId: 'healthy-row', content: 'Peer data stays intact.' }];", newText: "throw new Error('peer path regressed');"});
    const llm = {chat: async () => ({
      model: 'fixture', content: JSON.stringify({
        outcome: 'adapter_candidate', adapterKey: scenario === 'out_of_scope' ? 'another-adapter' : key,
        diagnosis: 'Use the current response field and keep both consumer contracts.', edits,
      }),
    })};
    const settings = createLlmSettings(app.settingsStore, llm);
    await settings.update({enabled: true, autoRepair: true, endpoint: 'https://model.example', model: 'fixture', apiKey: 'fixture-secret'});
    const checkedPreviews: string[] = [];
    const engine = {
      ...app.engine,
      preview: (...args: Parameters<typeof app.engine.preview>) => {
        if (args[3] && args[2]) checkedPreviews.push(args[2]);
        return app.engine.preview(...args);
      },
      runSource: async (...args: Parameters<typeof app.engine.runSource>) => {
        const run = await app.engine.runSource(...args);
        if (args[2] && scenario === 'concurrent_edit')
          await app.engine.store.savePlatformAdapter(key, {...original, code: original.code + '\n// newer manual revision'});
        return run;
      },
    };
    const conversations = createConversationStore(app.db);
    const store = createRepairStore(app.db);
    const locks = createLockManager();
    const legacy = scenario === 'publish' || scenario === 'peer_compile' ? await store.finish({
      id: randomUUID(), sourceId: target.id, status: 'unfixable', failureCode: 'SOURCE_SCHEMA_CHANGED',
      failureMessage: null, diagnosis: 'Shared protocol blocker in @omniweaver/adapters/' + key,
      model: 'fixture', committed: false, trigger: 'auto',
    }) : undefined;
    const repair = createRepairFixture({engine, store, settings, llm, locks, conversations});
    t.after(() => repair.close());
    await repair.maybeRepair(target.id);
    let result: Awaited<ReturnType<typeof repair.list>>[number] | undefined;
    for (let i = 0; i < 100 && !result; i++) {
      result = (await repair.list(target.id)).find(record => record.id !== legacy?.id);
      if (!result) await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.ok(result, 'Scheduled repair should reach a terminal record');
    assert.equal(result.report?.sharedAdapterScope, true);
    const saved = await engine.store.getPlatformAdapter(key);
    assert.ok(saved);
    if (scenario === 'publish') {
      assert.equal(result.status, 'succeeded', result.diagnosis ?? '');
      assert.equal(result.committed, true);
      assert.equal(saved.code, original.code.replace(oldFailure, fix));
      assert.deepEqual(checkedPreviews, [target.id, peer.id]);
      const [item] = await engine.store.listItems(target.id, 1, 0);
      assert.equal(item.externalId, 'recovered-row');
      assert.equal(item.content, 'Full body from the new field.');
      assert.equal(item.runId, result.runId);
      assert.equal((await engine.store.getSource(target.id))?.code, target.code);
      const next = await app.engine.runSource(target.id);
      assert.equal(next.status, 'succeeded', 'The ordinary collection path must load the published adapter');
    } else {
      assert.notEqual(result.status, 'succeeded');
      assert.equal(result.committed, false);
      assert.equal(saved.code, original.code + (scenario === 'concurrent_edit' ? '\n// newer manual revision' : ''));
      if (scenario === 'formal_failure') {
        assert.ok(result.runId);
        assert.equal((await engine.store.getRun(result.runId))?.status, 'failed');
      }
      if (scenario === 'out_of_scope' || scenario === 'peer_compile') assert.deepEqual(checkedPreviews, []);
    }
    if (scenario === 'peer_compile') {
      await repair.maybeRepair(target.id);
      assert.equal((await repair.list(target.id)).length, 2, 'A newly checked blocker must not be re-admitted indefinitely');
    }
    assert.equal(locks.has('source:' + target.id), false);
    assert.equal(locks.has('source:' + peer.id), false);
  });

test('a changed source that still fails supplies fresh failure evidence before proposing a repair', async t => {
  const app=await setup();t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'Fresh failure',type:'custom',url:'https://example.com/',code:initialCode,enabled:false,intervalSeconds:600});
  await addRun(app,source.id,'failed','SOURCE_SCHEMA_CHANGED: historical shape',1);
  await app.engine.saveSource({name:source.name,type:source.type,url:source.url,enabled:false,intervalSeconds:600,code:source.code+'\n// a later edit'},source.id);
  let runs=0,calls=0;const llm={chat:async(request:import('../src/ai/llm/client.ts').LlmChatRequest)=>{
    calls++;const prompt=request.messages.find(m=>m.role==='user')!.content;assert.match(prompt,/Latest failed run:\ncode: SOURCE_BODY_MISSING/);
    return {model:'fixture',content:JSON.stringify({outcome:'candidate',code:repairedCode,diagnosis:'Fresh body failure corrected.'})};
  }};
  const settings=createLlmSettings(app.settingsStore,llm);await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture'});
  const conversations=createConversationStore(app.db);
  const repair=createRepairFixture({engine:{...app.engine,runSource:async(id,signal)=>{
    if(runs++===0){await addRun(app,id,'failed','SOURCE_BODY_MISSING: current body',0);return (await app.engine.store.listRuns(id,1))[0]!;}
    return app.engine.runSource(id,signal);
  }},store:createRepairStore(app.db),settings,llm,conversations});t.after(()=>repair.close());
  const result=await repair.repair(source.id);assert.equal(result.status,'succeeded');assert.equal(calls,1);assert.equal(runs,2);
  const saved=JSON.stringify(await conversations.get(result.conversationId!,100,0));assert.match(saved,/sources_preview/);assert.match(saved,/SOURCE_BODY_MISSING/);assert.match(saved,/sources_run/);
});

test('a broken configured proxy is diagnosed with controls before spending model calls or changing the source', async t => {
  const app = await setup(); t.after(()=>app.db.close());
  let calls=0;
  const llm = { chat:async()=>{calls++;throw Error('model must not run');} };
  const settings=createLlmSettings(app.settingsStore,llm);
  await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture-key'});
  const source=await app.engine.saveSource({name:'Fixture feed',url:'https://target.example/feed',type:'custom',code:'export default async()=>[]',enabled:false,useProxy:true,intervalSeconds:600});
  await addRun(app,source.id,'failed','SOURCE_UNKNOWN: HTTP_FAILED',1);
  const conversations=createConversationStore(app.db);
  const repair=createRepairFixture({engine:app.engine,store:createRepairStore(app.db),settings,llm,conversations,
    networkDiagnose:createNetworkDiagnostics(async proxy=>async url=>{
      if(proxy)throw Error('ECONNREFUSED');
      return {status:200,url,headers:{},setCookies:[],body:Buffer.alloc(0)};
    }),
  });
  t.after(()=>repair.close());
  const result=await repair.repair(source.id);
  assert.equal(result.status,'needs_user');assert.equal(calls,0);assert.equal(result.committed,false);
  assert.equal((await app.engine.store.getSource(source.id))?.useProxy,true);
  assert.match(result.diagnosis??'',/平台代理当前不可用|当前平台代理不可用/);
  assert.match(result.diagnosis??'',/网络对照检查/);
  assert.equal(result.report?.reason, 'proxy');
  assert.match(result.report?.nextStep ?? '', /检查代理服务/);
  const history=await conversations.get(result.conversationId!,100,0);
  assert.match(JSON.stringify(history),/network_diagnose/);
  assert.match(JSON.stringify(history),/ECONNREFUSED/);
});
const initialCode = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
export default async function collect(_ctx: CollectorContext): Promise<CollectedItem[]> {
  return [{ externalId: 'seed', title: 'Seed item' }];
}`;
const repairedCode = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
export default async function collect(ctx: CollectorContext): Promise<CollectedItem[]> {
  await ctx.log('repair applied');
  return [{ externalId: 'repaired', title: 'Repaired item' }];
}`;

test('a verified entry migration previews and saves the new URL on the same source without duplicating its items', async t => {
  const app=await setup();t.after(()=>app.db.close());
  const code=`import type {CollectorContext,CollectedItem} from '@omniweaver/collector-sdk';
export default async function collect(ctx:CollectorContext):Promise<CollectedItem[]>{return [{externalId:'stable-guid',title:'Same channel',content:ctx.sourceUrl}];}`;
  const source=await app.engine.saveSource({name:'Migrating channel',url:'https://publisher.example/old.xml',type:'custom',code,config:{window:3},enabled:false,useProxy:false,intervalSeconds:600});
  await app.engine.runSource(source.id);
  const before=(await app.engine.store.listItems(source.id,10,0))[0]!;
  // Keep the synthetic failure strictly newer than the real run, including
  // when both timestamps otherwise fall within the same millisecond.
  await app.db.query("UPDATE collection_runs SET started_at=started_at - interval '1 minute',finished_at=finished_at - interval '1 minute' WHERE source_id=$1",[source.id]);
  await addRun(app,source.id,'failed','SOURCE_NOT_FOUND: Old entry moved',0);
  const llm={chat:async()=>({model:'fixture',content:JSON.stringify({outcome:'candidate',url:'https://new-publisher.example/feed.xml',diagnosis:'Official channel migration and GUID continuity verified.'})})};
  const settings=createLlmSettings(app.settingsStore,llm);
  await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture-key'});
  const conversations=createConversationStore(app.db);
  const repair=createRepairFixture({engine:app.engine,store:createRepairStore(app.db),settings,llm,conversations});t.after(()=>repair.close());
  const result=await repair.repair(source.id);
  assert.equal(result.status,'succeeded');assert.equal(result.committed,true);assert.ok(result.runId);
  const saved=await app.engine.store.getSource(source.id);
  assert.equal(saved?.url,'https://new-publisher.example/feed.xml');assert.equal(saved?.code,code);
  assert.deepEqual(saved?.config,{window:3});assert.equal(saved?.enabled,false);
  const items=await app.engine.store.listItems(source.id,10,0);
  assert.equal(items.length,1);assert.equal(items[0]!.id,before.id);assert.equal(items[0]!.content,saved?.url);
  const transcript=await conversations.get(result.conversationId!,100,0);
  assert.match(JSON.stringify(transcript), /repair_candidate_review/, 'Entry changes can affect collection identity and coverage');
  assert.match(JSON.stringify(transcript),/"url":"https:\/\/new-publisher\.example\/feed\.xml"/);
});

test('a rejected entry migration leaves the current source URL and code unchanged', async t => {
  const app=await setup();t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'Unverified migration',url:'https://publisher.example/old.xml',type:'custom',code:initialCode,config:{},enabled:false,useProxy:false,intervalSeconds:600});
  await addRun(app,source.id,'failed','SOURCE_NOT_FOUND',1);
  let round=0;const llm={chat:async()=>({model:'fixture',content:JSON.stringify(round++?{outcome:'unfixable',diagnosis:'The proposed new entry could not be verified.'}:{outcome:'candidate',url:'https://publisher.example/new.xml',diagnosis:'Proposed migration.'})})};
  const settings=createLlmSettings(app.settingsStore,llm);
  await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture-key'});
  const repair=createRepairFixture({engine:{...app.engine,preview:async input=>{
    if((input as {url:string}).url.endsWith('new.xml'))throw new Error('new entry verification failed');
    return app.engine.preview(input);
  }},store:createRepairStore(app.db),settings,llm});t.after(()=>repair.close());
  const result=await repair.repair(source.id);
  assert.equal(result.committed,false);assert.equal(result.status,'unfixable');
  const saved=await app.engine.store.getSource(source.id);assert.equal(saved?.url,source.url);assert.equal(saved?.code,initialCode);
});

async function fakeLlm(content: string, recoverFromBadResponses = false) {
  const requests: Array<Record<string, unknown>> = [];
  const sessions: Array<string | string[] | undefined> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    sessions.push(request.headers.session_id);
    if (recoverFromBadResponses && requests.length === 1) {
      response.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: 'repair-model',
        choices: [
          {
            message: {
              content:
                recoverFromBadResponses && requests.length === 2
                  ? 'Unstructured diagnosis'
                  : content,
            },
          },
        ],
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    sessions,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function addRun(
  app: Awaited<ReturnType<typeof setup>>,
  sourceId: string,
  status: 'failed' | 'succeeded',
  error: string | null,
  minutesAgo: number,
) {
  const startedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  await app.db.query(
    `INSERT INTO collection_runs(id,source_id,code_hash,status,started_at,finished_at,item_count,error,logs)
     VALUES ($1,$2,'test-hash',$3,$4,$4,$5,$6,$7)`,
    [
      randomUUID(),
      sourceId,
      status,
      startedAt,
      status === 'succeeded' ? 1 : 0,
      error,
      status === 'failed' ? '采集失败' : '采集成功',
    ],
  );
  await refreshStreak(app, sourceId);
  // This fixture describes the current artifacts failing at startedAt. Keep
  // their chronology consistent; tests of later edits update them afterward.
  await app.db.query("UPDATE sources SET updated_at=least(updated_at,$2::timestamptz - interval '1 second') WHERE id=$1", [sourceId, startedAt]);
  const source = await app.engine.store.getSource(sourceId);
  if (source) await app.db.query("UPDATE platform_adapters SET updated_at=least(updated_at,$2::timestamptz - interval '1 second') WHERE key=ANY($1::text[])", [await sourceAdapterKeys(source.code), startedAt]);
}

async function refreshStreak(
  app: Awaited<ReturnType<typeof setup>>,
  sourceId: string,
) {
  await app.db.query(
    `WITH last_success AS (
       SELECT max(started_at) AS at FROM collection_runs
       WHERE source_id=$1 AND status='succeeded'
     ), streak AS (
       SELECT count(*)::int AS n, min(r.started_at) AS since
       FROM collection_runs r, last_success
       WHERE r.source_id=$1 AND r.status='failed'
         AND (last_success.at IS NULL OR r.started_at > last_success.at)
     )
     UPDATE sources s SET consecutive_failures=streak.n, failing_since=streak.since
     FROM streak WHERE s.id=$1`,
    [sourceId],
  );
}

async function ageRuns(
  app: Awaited<ReturnType<typeof setup>>,
  sourceId: string,
  minutes = 10,
) {
  await app.db.query(
    `UPDATE collection_runs SET
       started_at=clock_timestamp()-$2 * interval '1 minute',
       finished_at=clock_timestamp()-$2 * interval '1 minute'
     WHERE source_id=$1`,
    [sourceId, minutes],
  );
  await refreshStreak(app, sourceId);
}

test('failure classification extracts wrapped codes and keeps unsafe failures out', () => {
  assert.equal(
    failureCodeOf('COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: missing list'),
    'SOURCE_SCHEMA_CHANGED',
  );
  assert.equal(failureCodeOf('RSS_PARSE_FAILED'), 'RSS_PARSE_FAILED');
  assert.equal(isRepairableFailure('INVALID_JSON: bad body'), true);
  assert.equal(isRepairableFailure('OUTPUT_INVALID: 0: missing'), true);
  assert.equal(
    isRepairableFailure('COLLECTOR_ERROR:SOURCE_AUTH_REQUIRED: expired'),
    false,
  );
  assert.equal(isRepairableFailure('HTTP_STATUS_429'), false);
  // Unclassified failures may be code defects, so automatic repair tries them.
  assert.equal(isRepairableFailure('SOURCE_UNKNOWN: some odd failure'), true);
  assert.equal(isRepairableFailure('COLLECTION_FAILED'), true);
  assert.equal(isRepairableFailure('COLLECTION_HOST_FAILED'), false);
  assert.equal(isRepairableFailure('SDK_OPERATION_FAILED'), false);
  assert.equal(isRepairableFailure('INVALID_ASSET_ARGUMENT'), true);
  assert.equal(isRepairableFailure('RSS_ITEM_INVALID'), true);
  assert.equal(isRepairableFailure('RSS_ITEM_LIMIT'), true);
  assert.equal(isRepairableFailure('HISTORY_QUERY_FAILED'), false);
  assert.equal(isRepairableFailure('HISTORY_RESULT_TOO_LARGE'), true);
  assert.equal(isRepairableFailure('BROWSER_OPERATION_FAILED'), true);
  for (const code of ['BROWSER_EGRESS_CONFIG_INVALID', 'BROWSER_EGRESS_NOT_CONFIGURED', 'BROWSER_EGRESS_UNSUPPORTED']) assert.equal(isRepairableFailure(code), false);
  assert.equal(isRepairableFailure('SANDBOX_EXECUTION_FAILED'), true);
  assert.equal(isRepairableFailure('SANDBOX_TIMEOUT'), true);
  assert.equal(isRepairableFailure('SANDBOX_GVISOR_REQUIRED'), false);
  assert.equal(isRepairableFailure('SANDBOX_PREPARATION_FAILED: stage=artifact code=ENOSPC'), false);
  assert.equal(isRepairableFailure('WORKSPACE_BUSY'), false);
  // Known environment, credential and infrastructure failures stay excluded.
  assert.equal(isRepairableFailure('SOURCE_ACCESS_DENIED'), false);
  assert.equal(isRepairableFailure('AUTH_REFRESH_FAILED'), false);
  assert.equal(isRepairableFailure('AUTH_OAUTH_RESPONSE_INVALID'), false);
  assert.equal(isRepairableFailure('HTTP_STATUS_503'), false);
  assert.equal(isRepairableFailure('NETWORK_DENIED'), false);
  assert.equal(isRepairableFailure('NETWORK_FAILED'), false);
  assert.equal(
    isRepairableFailure(
      'SANDBOX_PROCESS_FAILED: install exited with code 1 (E403)',
    ),
    false,
  );
  assert.equal(isRepairableFailure('BROWSER_TIMEOUT'), false);
  assert.equal(isRepairableFailure('PROXY_NOT_CONFIGURED'), false);
  assert.equal(isRepairableFailure('SANDBOX_WORKER_EXITED'), false);
  assert.equal(isRepairableFailure('SERVICE_RESTARTED'), false);
  assert.equal(isRepairableFailure('EXECUTION_LIMIT'), false);
  assert.equal(isRepairableFailure(null), false);
});

test('automatic repair does not allocate conversations or model work for host runtime failures', async () => {
  const app = await setup();
  let modelCalls = 0;
  const llm = { chat: async () => {
    modelCalls++;
    return { model: 'fixture', content: JSON.stringify({ outcome: 'unfixable', diagnosis: 'Host maintenance required.' }) };
  } };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({ endpoint: 'https://model.example', model: 'fixture', apiKey: 'fixture-not-a-real-key', enabled: true, autoRepair: true });
  let failure = '';
  const engine = createCollectorEngine({
    store: {
      ...app.store,
      complete: async (...args) => {
        if (failure === 'COLLECTION_HOST_FAILED')
          throw new Error('ENOENT: fixture-private host query');
        return app.store.complete(...args);
      },
    },
    capabilities: () => ({}),
    execute: async () => {
      if (failure === 'COLLECTION_HOST_FAILED') return [];
      throw new ExecutionError(failure);
    },
  });
  const repair = createRepairService({ engine, store: createRepairStore(app.db), settings, llm, conversations: createConversationStore(app.db) });
  try {
    for (const [index, code] of [
      'SANDBOX_PREPARATION_FAILED: stage=workspace code=ENOSPC',
      'SANDBOX_GVISOR_REQUIRED',
      'WORKSPACE_BUSY',
      'COLLECTION_HOST_FAILED',
    ].entries()) {
      failure = code;
      const source = await engine.saveSource({ name: 'Host failure fixture', url: `https://fixture.example/host-${index}`, type: 'custom', code: initialCode, enabled: true, intervalSeconds: 600 });
      const run = await engine.runSource(source.id);
      assert.equal(run.status, 'failed');
      assert.equal(run.error, code);
      await addRun(app, source.id, 'failed', code, 300);
      await addRun(app, source.id, 'failed', code, 250);
      await repair.maybeRepair(source.id);
      assert.deepEqual(await repair.list(source.id), []);
      assert.equal((await app.store.getSource(source.id))?.code, initialCode);
    }
    assert.equal(modelCalls, 0);
    assert.equal((await createConversationStore(app.db).list({ limit: 10, offset: 0 })).length, 0);
  } finally {
    await repair.close();
    await app.db.close();
  }
});

test('automatic repair starts for an unclassified failure code', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({
      outcome: 'needs_user',
      diagnosis: '未知失败，需要人工确认',
    }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
    autoRepair: true,
  });
  const repairService = createRepairFixture({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm: client,
  });
  const source = await app.engine.saveSource({
    name: 'Unknown failure source',
    url: 'https://example.com/unknown',
    type: 'custom',
    code: initialCode,
    enabled: true,
    intervalSeconds: 600,
  });
  await addRun(app, source.id, 'failed', 'SOURCE_UNKNOWN: odd payload', 300);
  await addRun(app, source.id, 'failed', 'SOURCE_UNKNOWN: odd payload', 250);
  await repairService.maybeRepair(source.id);
  let record = (await repairService.list(source.id)).find(
    (item) => item.status !== 'running',
  );
  for (let attempt = 0; !record && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    record = (await repairService.list(source.id)).find(
      (item) => item.status !== 'running',
    );
  }
  assert.ok(record, 'automatic repair should start for SOURCE_UNKNOWN');
  assert.equal(record.trigger, 'auto');
  assert.match(JSON.stringify(llm.requests), /SOURCE_UNKNOWN/);
});

for (const withTools of [false, true]) test(`repair conversations retain core guidance and load authoring contracts on demand: ${withTools}`, async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({ outcome: 'unfixable', diagnosis: 'Needs a human.' }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
  });
  const repairStore = createRepairStore(app.db);
  const conversations = createConversationStore(app.db);
  const repairService = createRepairFixture({
    engine: app.engine,
    store: repairStore,
    settings,
    llm: client,
    conversations,
    ...(withTools ? { tools: () => createPlatformTools({} as PlatformServices) } : {}),
  });
  const source = await app.engine.saveSource({
    name: 'Prompt source',
    url: 'https://example.com/prompt',
    type: 'custom',
    code: initialCode,
    config: {},
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: missing list',
    5,
  );
  // start() returns before the background repair finishes; poll for the record.
  const record = await repairService.repair(source.id);
  assert.ok(record?.conversationId);
  const conversation = await conversations.get(record.conversationId!, 20, 0);
  assert.equal(conversation?.title, '修复 Prompt source');
  assert.equal(conversation?.sourceName, 'Prompt source');
  const prompt = conversation?.messages.find(
    (message) =>
      Boolean(message.content) &&
      typeof message.content === 'object' &&
      'repairPrompt' in (message.content as Record<string, unknown>),
  );
  assert.ok(prompt);
  assert.equal(prompt.role, 'system');
  const value = (
    prompt.content as {
      repairPrompt: { system: string; user: string; tools: string[] };
    }
  ).repairPrompt;
  assert.match(value.system, /Contract:/);
  if (withTools) {
    assert.match(value.system, /Read platform_contract before writing or changing code/);
    assert.ok(!value.system.includes('\"declarations\":'));
    assert.ok(value.tools.includes('platform_contract'));
  } else assert.ok(value.system.includes('\"declarations\":'));
  assert.match(value.user, /Source metadata:/);
  // The editable repair scene owns the method. Replacing that scene must
  // not leave a second copy of its instructions in the evidence message.
  assert.match(value.system, /return minimal exact edits against the supplied original source/);
  assert.doesNotMatch(value.user, /return minimal exact edits against the supplied original source/);
  assert.ok(value.user.includes(`"id": "${source.id}"`));
  assert.match(value.user, /https:\/\/example\.com\/prompt/);
  assert.match(value.user, /export default async function collect/);
  assert.ok(!value.tools.includes('sources_get'));
  assert.equal(value.tools.includes('skills_read'),withTools);
  if(!withTools)assert.deepEqual(value.tools,[]);
  assert.match(value.user, /"intervalSeconds": 600/);
  assert.ok(!JSON.stringify(conversation).includes('repair-secret'));
});

test('repair conversation records live research, sanitized tool evidence and host verification stages', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const source = await app.engine.saveSource({
    name: 'Visible repair',
    url: 'https://example.com/feed',
    type: 'custom',
    code: initialCode,
    config: {},
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await addRun(
    app,
    source.id,
    'failed',
    'SOURCE_SCHEMA_CHANGED: missing list',
    1,
  );
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let rounds = 0;
  const llm = {
    async chat() {
      if (++rounds === 1)
        return {
          model: 'fixture',
          content: '先核对当前来源。',
          toolCalls: [
            {
              id: 'lookup',
              type: 'function' as const,
              function: {
                name: 'items_list',
                arguments: JSON.stringify({ sourceId: source.id }),
              },
            },
          ],
        };
      await gate;
      return {
        model: 'fixture',
        content: JSON.stringify({
          outcome: 'candidate',
          diagnosis: 'Adjusted the parser using observed evidence.',
          code: repairedCode,
        }),
      };
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://model.example',
    model: 'fixture',
    apiKey: 'model-secret',
    enabled: true,
  });
  const conversations = createConversationStore(app.db);
  const tools = createPlatformTools({} as PlatformServices);
  tools.invoke = async () => ({
    apiKey: 'trace-secret',
    text: 'Bearer hidden-credential',
    body: 'x'.repeat(15000),
  });
  const repair = createRepairFixture({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm,
    conversations,
    tools: () => tools,
  });
  const started = await repair.start(source.id);
  t.after(release);
  let history;
  for (let i = 0; i < 80; i++) {
    history = await conversations.get(started.conversationId!, 100, 0);
    if (
      history?.messages.some((m) =>
        JSON.stringify(m.content).includes('"state":"output-available"'),
      )
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await repair.get(started.id))?.status, 'running');
  const live = JSON.stringify(
    history?.messages.filter((m) => m.role !== 'system'),
  );
  assert.match(live, /请修复数据源「Visible repair」/);
  assert.match(live, /先核对当前来源/);
  const liveAssistant = history?.messages.filter(
    (message) => message.role === 'assistant',
  );
  assert.equal(
    liveAssistant?.length,
    1,
    'one live assistant turn, not one message per event',
  );
  const liveId = liveAssistant?.[0]?.id;
  assert.match(live, /items_list/);
  assert.match(live, /dynamic-tool/);
  assert.match(live, /truncated/);
  assert.match(live, /redacted/);
  assert.doesNotMatch(live, /trace-secret|hidden-credential|model-secret/);
  release();
  for (
    let i = 0;
    i < 80 && (await repair.get(started.id))?.status === 'running';
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 20));
  const final = await repair.get(started.id);
  assert.equal(final?.status, 'succeeded');
  history = await conversations.get(started.conversationId!, 100, 0);
  const saved = JSON.stringify(
    history?.messages.filter((m) => m.role !== 'system'),
  );
  assert.match(saved, /编译并预览/);
  assert.match(saved, /正在保存来源修改/);
  assert.match(saved, /正式采集/);
  assert.ok(saved.includes(final!.runId!));
  assert.equal(history?.status, 'completed');
  assert.equal(
    history?.messages.filter((message) => message.role === 'assistant').length,
    1,
  );
  assert.equal(
    history?.messages.find((message) => message.role === 'assistant')?.id,
    liveId,
  );
  assert.match(saved, /data-repair-result/);
});

test('repair supplies only imported adapter code and starts its model budget after proxy preflight', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const adapterCode = 'export async function readFixture() { return []; }';
  await app.engine.store.savePlatformAdapter('fixture-feed', {
    name: 'Fixture',
    description: '',
    code: adapterCode,
  });
  await app.engine.store.savePlatformAdapter('unrelated-feed', {
    name: 'Unrelated',
    description: '',
    code: 'export const unrelated = 1;',
  });
  const source = await app.engine.saveSource({
    name: 'Imported fixture',
    url: 'https://example.com/',
    type: 'api',
    code: `import { readFixture } from '@omniweaver/adapters/fixture-feed';\nexport default async function collect() { return readFixture(); }`,
    config: {},
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await addRun(app, source.id, 'failed', 'BROWSER_OPERATION_FAILED', 1);
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => realNow() + offset);
  let called = false;
  const llm = {
    async chat(request: import('../src/ai/llm/client.ts').LlmChatRequest) {
      called = true;
      assert.ok(
        request.timeoutMs! > 290000,
        'proxy preflight must not consume the model allowance',
      );
      const evidence = request.messages.find((m) => m.role === 'user')!.content;
      assert.ok(evidence.includes(adapterCode));
      assert.equal(evidence.includes('export const unrelated'), false);
      return {
        model: 'fixture',
        content: '{"outcome":"needs_user","diagnosis":"Need access"}',
      };
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://model.example',
    model: 'fixture',
    apiKey: 'test-secret',
    enabled: true,
  });
  const repair = createRepairFixture({
    engine: {
      ...app.engine,
      preview: async () => {
        offset = 240000;
        throw new Error('preflight failed');
      },
    },
    store: createRepairStore(app.db),
    settings,
    llm,
    proxyProvider: async () => 'http://proxy.example:8000',
  });
  const result = await repair.repair(source.id);
  assert.equal(called, true);
  assert.equal(result.status, 'needs_user');
});

test('shutdown aborts a model request, persists its interruption and closes the conversation before returning', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const source = await app.engine.saveSource({
    name: 'Interrupt fixture',
    url: 'https://example.com/',
    type: 'custom',
    code: initialCode,
    config: {},
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
  let entered: () => void = () => {};
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const llm = {
    async chat(request: import('../src/ai/llm/client.ts').LlmChatRequest) {
      entered();
      return await new Promise<never>((_resolve, reject) =>
        request.signal!.addEventListener(
          'abort',
          () => reject(new Error('interrupted')),
          { once: true },
        ),
      );
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://model.example',
    model: 'fixture',
    apiKey: 'test-secret',
    enabled: true,
  });
  const conversations = createConversationStore(app.db);
  const repair = createRepairFixture({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm,
    conversations,
  });
  const started = await repair.start(source.id);
  await requested;
  await repair.close();
  const record = await repair.get(started.id);
  assert.equal(record?.status, 'failed');
  assert.equal(record?.committed, false);
  assert.match(record?.diagnosis ?? '', /SERVICE_RESTARTED/);
  assert.match(record?.diagnosis ?? '', /## 结论/);
  assert.match(record?.diagnosis ?? '', /本轮未提交来源修改/);
  assert.match(record?.diagnosis ?? '', /平台维护者/);
  assert.equal(
    (await conversations.get(started.conversationId!, 100, 0))?.status,
    'failed',
  );
  assert.equal(
    (await createRepairStore(app.db).get(started.id))?.id,
    started.id,
  );
  await assert.rejects(repair.start(source.id), /SERVICE_RESTARTED/);
  await repair.close();
});

test('shutdown during verification preserves committed code and the interrupted run id', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const source = await app.engine.saveSource({
    name: 'Commit fixture',
    url: 'https://example.com/',
    type: 'custom',
    code: initialCode,
    config: {},
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
  let entered: () => void = () => {};
  const verifying = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const llm = {
    async chat() {
      return {
        model: 'fixture',
        content: JSON.stringify({
          outcome: 'candidate',
          diagnosis: 'Fixed parser',
          code: repairedCode,
        }),
      };
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    endpoint: 'https://model.example',
    model: 'fixture',
    apiKey: 'test-secret',
    enabled: true,
  });
  const repair = createRepairFixture({
    engine: {
      ...app.engine,
      runSource: async (id, signal) => {
        entered();
        await new Promise<void>((resolve) =>
          signal!.addEventListener('abort', () => resolve(), { once: true }),
        );
        return app.engine.runSource(id, signal);
      },
    },
    store: createRepairStore(app.db),
    settings,
    llm,
  });
  const started = await repair.start(source.id);
  await verifying;
  await repair.close();
  const result = await repair.get(started.id);
  assert.equal(result?.status, 'failed');
  assert.equal(result?.committed, true);
  assert.ok(result?.runId);
  assert.match(result?.diagnosis ?? '', /SERVICE_RESTARTED/);
  assert.match(result?.diagnosis ?? '', /来源修改已经保存/);
  assert.match(result?.diagnosis ?? '', new RegExp(result!.runId!));
  assert.equal(
    (await app.engine.store.getSource(source.id))?.code,
    repairedCode,
  );
  assert.equal(
    (await app.engine.store.listRuns(source.id, 1))[0]?.id,
    result?.runId,
  );
});

test('startup recovery marks only unfinished repair conversations and is idempotent', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const conversations = createConversationStore(app.db);
  const interrupted = await conversations.create({
    kind: 'auto_repair',
    title: 'Interrupted',
  });
  const chat = await conversations.create({
    kind: 'internal_chat',
    title: 'Unrelated chat',
  });
  const completed = await conversations.create({
    kind: 'auto_repair',
    title: 'Completed',
  });
  await conversations.finish(completed.id, 'completed');
  await conversations.interruptRepairs();
  await conversations.interruptRepairs();
  const recovered = await conversations.get(interrupted.id, 100, 0);
  assert.equal(recovered?.status, 'failed');
  assert.equal(recovered?.messages.length, 1);
  assert.match(JSON.stringify(recovered?.messages), /SERVICE_RESTARTED/);
  assert.match(JSON.stringify(recovered?.messages), /不能据此认定原站、代理或模型故障/);
  assert.equal((await conversations.get(chat.id, 100, 0))?.status, 'running');
  assert.equal(
    (await conversations.get(completed.id, 100, 0))?.status,
    'completed',
  );
});

test('auto repair recovers from a model disconnect and malformed candidate, then persists the verified result', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({
      outcome: 'candidate',
      diagnosis: 'The response shape moved.',
      code: repairedCode,
    }),
    true,
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
    autoRepair: true,
  });
  const repairStore = createRepairStore(app.db);
  const conversations = createConversationStore(app.db);
  const repairService = createRepairFixture({
    engine: app.engine,
    store: repairStore,
    settings,
    llm: client,
    conversations,
  });
  const source = await app.engine.saveSource({
    name: 'Repairable source',
    description: 'Group conversation',
    contentKind: 'message',
    url: 'https://example.com/source',
    type: 'custom',
    code: initialCode,
    config: {},
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await app.engine.runSource(source.id);
  await ageRuns(app, source.id, 300);
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: missing list',
    245,
  );
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_SELECTOR_MISSING: missing row',
    1,
  );

  await repairService.maybeRepair(source.id);
  let records = await repairService.list(source.id);
  for (let attempt = 0; attempt < 40 && records.length === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    records = await repairService.list(source.id);
  }
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'succeeded', JSON.stringify(records[0]));
  assert.equal(records[0].failureCode, 'SOURCE_SELECTOR_MISSING');
  assert.equal(records[0].model, 'repair-model');
  assert.match(records[0].diagnosis ?? '', /response shape moved/);
  assert.equal(JSON.stringify(records[0]).includes('Repaired item'), false);
  assert.equal(llm.requests.length, 3);
  assert.deepEqual(llm.requests[1], llm.requests[0]);
  assert.deepEqual(llm.sessions, Array(3).fill(records[0].id));
  assert.deepEqual(llm.requests[2].response_format, { type: 'json_object' });
  assert.equal(llm.requests[2].tools, undefined);
  const conversation = await conversations.get(
    records[0].conversationId!,
    100,
    0,
  );
  assert.match(
    JSON.stringify(conversation?.messages),
    /UND_ERR_SOCKET.*正在重试本轮/,
  );
  assert.match(JSON.stringify(llm.requests[0]), /SOURCE_SELECTOR_MISSING/);
  assert.match(JSON.stringify(llm.requests[0]), /host-selected source/);
  assert.match(JSON.stringify(llm.requests[0]), /externalId/);
  assert.match(JSON.stringify(llm.requests[0]), /references\/research.md/);
  assert.match(JSON.stringify(llm.requests[0]), /## Output language/);
  assert.match(
    JSON.stringify(llm.requests[0]),
    /`zh` \(Simplified Chinese \(简体中文\)\) \(default\)/,
  );
  const saved = await app.engine.store.getSource(source.id);
  assert.match(saved?.code ?? '', /repair applied/);
  assert.equal(saved?.contentKind, 'message');
  assert.equal(saved?.description, 'Group conversation');
  const latest = await app.engine.store.listRuns(source.id, 1);
  assert.equal(latest[0].status, 'succeeded');
  assert.equal(records[0].runId, latest[0].id);
  assert.ok(
    (await app.engine.store.listItems(source.id, 10, 0)).some(
      (item) =>
        item.externalId === 'repaired' && item.runId === records[0].runId,
    ),
  );

  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    secretStore: app.secretStore,
    settingsStore: app.settingsStore,
    llmSettings: settings,
    repairService,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, method = 'GET', value?: unknown) =>
    fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });

  await ageRuns(app, source.id);
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_PARSE_FAILED: invalid xml',
    5,
  );
  const manual = await request(`/api/sources/${source.id}/repair`, 'POST');
  assert.equal(manual.status, 200);
  const manualBody = await manual.json();
  assert.equal(manualBody.started, true);
  let finished: any;
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await request(`/api/repairs/${manualBody.repairId}`);
    if (current.status === 200) {
      finished = await current.json();
      if (finished.status !== 'running') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(finished.status, 'no_change');
  assert.equal(finished.committed, false);
  assert.equal(JSON.stringify(finished).includes('Repaired item'), false);
  const listed = await request(`/api/sources/${source.id}/repairs?limit=10`);
  assert.equal(listed.status, 200);
  const listedBody = await listed.json();
  assert.equal(listedBody.length, 2);
  assert.equal(JSON.stringify(listedBody).includes('proposed_code'), false);
});

test('auto repair refuses non-repairable failures while manual diagnosis still runs', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({
      outcome: 'needs_user',
      diagnosis: '登录已失效，需要重新登录',
    }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
    autoRepair: true,
  });
  const repairService = createRepairFixture({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm: client,
  });
  const source = await app.engine.saveSource({
    name: 'Auth source',
    url: 'https://example.com/auth',
    type: 'custom',
    code: initialCode,
    auth: { driverKey: 'example' },
    useProxy: false,
    enabled: true,
    intervalSeconds: 600,
  });
  await app.engine.runSource(source.id);
  await ageRuns(app, source.id);
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: missing list',
    2,
  );
  await repairService.maybeRepair(source.id);
  assert.equal((await repairService.list(source.id)).length, 0);
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_AUTH_REQUIRED: login expired',
    1,
  );
  await repairService.maybeRepair(source.id);
  assert.equal((await repairService.list(source.id)).length, 0);
  assert.equal(llm.requests.length, 0);
  // Manual diagnosis is not limited to the automatic repair codes.
  const manual = await repairService.repair(source.id);
  assert.equal(manual.status, 'needs_user');
  assert.equal(manual.committed, false);
  const records = await repairService.list(source.id);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'needs_user');
  assert.equal(records[0].diagnosis, '登录已失效，需要重新登录');
  assert.equal(llm.requests.length, 1);
});

test('manual repair can start after one failure and keeps committed=true when formal verification throws', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({
      outcome: 'candidate',
      diagnosis: 'Correct the response parser',
      code: repairedCode,
    }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'fixture-secret',
    enabled: true,
  });
  const source = await app.engine.saveSource({
    name: 'Manual repair',
    url: 'https://example.com/source',
    type: 'custom',
    code: initialCode,
    config: {},
    enabled: false,
    intervalSeconds: 1200,
  });
  await addRun(
    app,
    source.id,
    'failed',
    'SOURCE_SCHEMA_CHANGED: response shape changed',
    1,
  );
  const repair = createRepairFixture({
    engine: {
      ...app.engine,
      runSource: async () => {
        throw new Error('verification unavailable');
      },
    },
    store: createRepairStore(app.db),
    settings,
    llm: client,
  });
  const result = await repair.repair(source.id);
  assert.equal(result.status, 'failed');
  assert.equal(result.committed, true);
  assert.equal(result.report?.reason, 'verification_failed');
  assert.match(
    (await app.engine.store.getSource(source.id))?.code ?? '',
    /repair applied/,
  );
});

test('two rejected candidates never replace the previous source code', async (t) => {
  const app = await setup();
  const badCode =
    "import type {CollectorContext} from '@omniweaver/collector-sdk'; export default async function collect(ctx:CollectorContext) { ctx.fail('SOURCE_PARSE_FAILED','No valid response'); return []; }";
  const llm = await fakeLlm(
    JSON.stringify({
      outcome: 'candidate',
      diagnosis: 'Attempt failed',
      code: badCode,
    }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'fixture-secret',
    enabled: true,
  });
  const source = await app.engine.saveSource({
    name: 'Preview rejection',
    url: 'https://example.com/source',
    type: 'custom',
    code: initialCode,
    config: {},
    enabled: false,
    intervalSeconds: 1200,
  });
  await addRun(
    app,
    source.id,
    'failed',
    'SOURCE_SCHEMA_CHANGED: response shape changed',
    1,
  );
  let previews = 0;
  const repair = createRepairFixture({
    engine: {
      ...app.engine,
      preview: (...args) => {
        previews++;
        return app.engine.preview(...args);
      },
    },
    store: createRepairStore(app.db),
    settings,
    llm: client,
  });
  const result = await repair.repair(source.id);
  assert.equal(result.status, 'unfixable');
  assert.equal(result.committed, false);
  assert.equal(
    (await app.engine.store.getSource(source.id))?.code,
    initialCode,
  );
  assert.equal(llm.requests.length, 2);
  assert.equal(previews, 1, 'An identical rejected candidate is not previewed again');
});

test('an unchanged run disproves the initial diagnosis and supplies the error for a verified repair', async t => {
  const app = await setup();
  t.after(() => app.db.close());
  const source = await app.engine.saveSource({
    name: 'Transient diagnosis fixture',
    type: 'custom',
    url: 'https://example.com/feed',
    code: "import type { CollectorContext } from '@omniweaver/collector-sdk'; export default async function(ctx: CollectorContext) { ctx.fail('SOURCE_SCHEMA_CHANGED', 'current response is missing the entries field'); return []; }",
    enabled: false,
  });
  await addRun(app, source.id, 'failed', 'SOURCE_PARSE_FAILED: historical parse error', 1);
  let calls = 0;
  const llm = {
    chat: async (request: import('../src/ai/llm/client.ts').LlmChatRequest) => {
      const proposal = calls++ === 0
        ? { outcome: 'no_change', diagnosis: 'This may have been transient.' }
        : { outcome: 'candidate', code: repairedCode, summary: 'Use the current response shape.', diagnosis: 'The fresh run identified the missing entries field.' };
      if (calls === 2) assert.match(request.messages.at(-2)?.content ?? '', /current response is missing the entries field/);
      return { model: 'fixture', content: JSON.stringify(proposal) };
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({ enabled: true, endpoint: 'https://model.example', model: 'fixture', apiKey: 'fixture-key' });
  const store = createRepairStore(app.db);
  const conversations = createConversationStore(app.db);
  const repair = createRepairFixture({ engine: app.engine, store, settings, llm, conversations });
  t.after(() => repair.close());

  const result = await repair.repair(source.id);
  assert.equal(calls, 2);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.committed, true);
  assert.equal(result.failureCode, 'SOURCE_PARSE_FAILED');
  assert.equal((await store.get(result.id))?.report?.summary, 'Use the current response shape.');
  const [formal, unchanged] = await app.engine.store.listRuns(source.id, 2);
  assert.equal(formal.status, 'succeeded');
  assert.equal(result.runId, formal.id);
  assert.match(unchanged.error ?? '', /current response is missing the entries field/);
  assert.equal((await conversations.get(result.conversationId!, 100, 0))?.repairOutcome, 'succeeded');
});

test('repair lessons group sibling sources by site and keep the newest per code', async () => {
  const app = await setup();
  try {
    const a = await app.engine.saveSource({
      name: 'Site A',
      url: 'https://example.com/a',
      type: 'custom',
      code: initialCode,
      useProxy: false,
      enabled: false,
      intervalSeconds: 600,
    });
    const b = await app.engine.saveSource({
      name: 'Site B',
      url: 'https://www.example.com/b',
      type: 'custom',
      code: initialCode,
      useProxy: false,
      enabled: false,
      intervalSeconds: 600,
    });
    const insert = (
      sourceId: string,
      code: string,
      diagnosis: string,
      status: string,
      age: string,
    ) =>
      app.db.query(
        `INSERT INTO source_repairs
         (id,source_id,status,failure_code,failure_message,diagnosis,model,committed,created_at)
         VALUES ($1,$2,$3,$4,'message',$5,'model',false,clock_timestamp() - $6::interval)`,
        [randomUUID(), sourceId, status, code, diagnosis, age],
      );
    await insert(
      a.id,
      'SOURCE_SCHEMA_CHANGED',
      'older parse lesson',
      'unfixable',
      '2 hours',
    );
    await insert(
      b.id,
      'SOURCE_SCHEMA_CHANGED',
      'newer parse lesson',
      'succeeded',
      '1 hour',
    );
    await insert(
      b.id,
      'SOURCE_AUTH_REQUIRED',
      'auth lesson',
      'unfixable',
      '3 hours',
    );
    const lessons = await createRepairStore(app.db).lessons('example.com', 4);
    assert.equal(lessons.length, 2);
    assert.equal(lessons[0].failureCode, 'SOURCE_SCHEMA_CHANGED');
    assert.match(lessons[0].diagnosis, /newer parse lesson/);
    assert.equal(lessons[1].failureCode, 'SOURCE_AUTH_REQUIRED');
  } finally {
    await app.db.close();
  }
});

test('manual diagnosis of an unknown failure includes previous site lessons', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({
      outcome: 'needs_user',
      diagnosis: '站点限制出口地区，需要代理或备用官方域名',
    }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
  });
  const source = await app.engine.saveSource({
    name: 'Blocked site',
    url: 'https://blocked.example.com/list',
    type: 'custom',
    code: initialCode,
    useProxy: false,
    enabled: false,
    intervalSeconds: 600,
  });
  await addRun(app, source.id, 'failed', 'SOURCE_UNKNOWN: ACCESS_DENIED', 1);
  await app.db.query(
    `INSERT INTO source_repairs
     (id,source_id,status,failure_code,failure_message,diagnosis,model,committed)
     VALUES ($1,$2,'unfixable','SOURCE_UNKNOWN','blocked','Previous: try the mobile API','model',false)`,
    [randomUUID(), source.id],
  );
  const repairService = createRepairFixture({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm: client,
    networkDiagnose: async () => ({ checkedAt: new Date().toISOString(), conclusion: 'target_http_error', proxyConfigured: false,
      probes: [{route:'direct',target:'source',url:'https://blocked.example.com/list',status:403,elapsedMs:1}] }),
  });
  const record = await repairService.repair(source.id);
  assert.equal(record.status, 'needs_user');
  assert.match(JSON.stringify(llm.requests[0]), /Previous: try the mobile API/);
  assert.match(JSON.stringify(llm.requests[0]), /observedAt/);
  // No proxy is configured, so the final diagnosis must tell the operator.
  assert.match(record.diagnosis ?? '', /未配置代理/);
});

test('a later empty failure does not hide selected-source page and preview evidence', async t => {
  const app=await setup();t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'Resumable migration',url:'https://publisher.example/old.xml',type:'custom',code:initialCode,enabled:false,useProxy:false,intervalSeconds:600});
  await addRun(app,source.id,'failed','SOURCE_NOT_FOUND',1);
  const conversations=createConversationStore(app.db), store=createRepairStore(app.db);
  const older=await conversations.create({kind:'auto_repair',sourceId:source.id,title:'Useful checks'});
  const trace=createRepairTranscript(conversations,older.id);
  await trace.tool({type:'tool-result',id:'official',name:'research_open_page',input:{url:'https://publisher.example/',purpose:'Find the current feed'},output:{links:[{href:'https://publisher.example/current.xml',text:'Official RSS'}]}});
  await trace.tool({type:'tool-result',id:'preview',name:'sources_preview',input:{id:source.id,overrides:{code:'disposable-diagnostic-code'}},output:{error:'SOURCE_NOT_FOUND',message:'Observed old entry HTTP 404'}});
  await conversations.finish(older.id,'failed');
  await store.finish({id:randomUUID(),sourceId:source.id,status:'failed',failureCode:'SOURCE_NOT_FOUND',failureMessage:'old entry',diagnosis:'Investigation interrupted',model:'fixture',committed:false,conversationId:older.id});
  const empty=await conversations.create({kind:'auto_repair',sourceId:source.id,title:'Empty model failure'});
  await conversations.finish(empty.id,'failed');
  await store.finish({id:randomUUID(),sourceId:source.id,status:'failed',failureCode:'SOURCE_NOT_FOUND',failureMessage:'old entry',diagnosis:'LLM_NETWORK_FAILED',model:'fixture',committed:false,conversationId:empty.id});
  const llm={chat:async(request:import('../src/ai/llm/client.ts').LlmChatRequest)=>{
    const evidence=request.messages.find(m=>m.role==='user'&&m.content.includes('priorInvestigation'))?.content??'';
    assert.match(evidence,/Official RSS/);assert.match(evidence,/Observed old entry HTTP 404/);
    assert.doesNotMatch(evidence,/disposable-diagnostic-code/);
    return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":"Saved checks reviewed; current replacement remains unverified."}'};
  }};
  const settings=createLlmSettings(app.settingsStore,llm);await settings.update({enabled:true,endpoint:'https://model.example',model:'fixture',apiKey:'fixture-key'});
  const repair=createRepairFixture({engine:app.engine,store,settings,llm,conversations});t.after(()=>repair.close());
  const result=await repair.repair(source.id);assert.equal(result.status,'unfixable');
});

test('a configured proxy is tried before asking the model to change code', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({ outcome: 'needs_user', diagnosis: '站点限制出口地区' }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
  });
  const source = await app.engine.saveSource({
    name: 'Blocked site two',
    url: 'https://blocked.example.org/list',
    type: 'custom',
    code: initialCode,
    useProxy: false,
    enabled: false,
    intervalSeconds: 600,
  });
  await addRun(app, source.id, 'failed', 'SOURCE_UNKNOWN: ACCESS_DENIED', 1);
  const repairService = createRepairFixture({
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm: client,
    proxyProvider: async () => 'http://127.0.0.1:7890',
  });
  const record = await repairService.repair(source.id);
  assert.equal(record.status, 'succeeded');
  assert.match(record.diagnosis ?? '', /已为该来源启用代理/);
  assert.equal((await app.engine.store.getSource(source.id))!.useProxy, true);
  assert.equal(llm.requests.length, 0);
});

for (const changed of [false, true]) test(changed
  ? 'repair release controls the cooldown when the failure code changes'
  : 'automatic repair waits for the backoff window after a failed attempt', async (t) => {
  const app = await setup();
  const llm = await fakeLlm(
    JSON.stringify({ outcome: 'unfixable', diagnosis: 'still broken' }),
  );
  t.after(async () => {
    await llm.close();
    await app.db.close();
  });
  const client = createLlmClient();
  const settings = createLlmSettings(app.settingsStore, client);
  await settings.update({
    endpoint: llm.origin,
    model: 'repair-model',
    apiKey: 'repair-secret',
    enabled: true,
    autoRepair: true,
  });
  const {createPolicies} = await import('../src/policies/service.ts');
  const {fixtureExecute} = await import('@omniweaver/runtime/testing');
  const policies = createPolicies(app.settingsStore,fixtureExecute,fixturePolicy);
  const repairService = createRepairFixture({
    policies,
    engine: app.engine,
    store: createRepairStore(app.db),
    settings,
    llm: client,
  });
  const source = await app.engine.saveSource({
    name: 'Backoff source',
    url: 'https://example.com/backoff',
    type: 'custom',
    code: initialCode,
    enabled: true,
    intervalSeconds: 600,
  });
  await app.engine.runSource(source.id);
  await ageRuns(app, source.id, 300);
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: missing list',
    245,
  );
  await addRun(
    app,
    source.id,
    'failed',
    'COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: still missing',
    1,
  );
  await app.db.query(
    `INSERT INTO source_repairs
     (id,source_id,status,failure_code,failure_message,diagnosis,model,committed,trigger)
     VALUES ($1,$2,'failed',$3,'missing','candidate rejected','model',false,'auto')`,
    [randomUUID(), source.id, changed ? 'SOURCE_OTHER' : 'SOURCE_SCHEMA_CHANGED'],
  );
  await repairService.maybeRepair(source.id);
  assert.equal(llm.requests.length, 0);
  assert.equal((await repairService.list(source.id)).length, 1);

  await app.db.query("UPDATE source_repairs SET created_at=now()-interval '90 minutes',finished_at=now() WHERE source_id=$1",[source.id]);
  await repairService.maybeRepair(source.id);
  assert.equal((await repairService.list(source.id)).length,1);
  const {sample,code}=await policies.get('repair');
  const delay = changed ? '6 * 60' : '12 * 60';
  const trial={id:'repair',sample,code:code.replace(delay,'60')};
  const {hash}=await policies.preview(trial);
  const bad={...trial,code:code.replace(delay,'1')};
  const preview=await policies.preview(bad);
  await assert.rejects(policies.change({action:'save',trial:bad,expectedHash:preview.hash,expectedRevision:null}),{code:'POLICY_INVALID'});
  await policies.change({action:'save',trial,expectedHash:hash,expectedRevision:null});
  if (changed) {
    // A -> B -> A. Shortening the B cooldown alone cannot bypass A's backoff.
    await app.db.query(
      `INSERT INTO source_repairs
       (id,source_id,status,failure_code,failure_message,diagnosis,model,committed,trigger,created_at,finished_at)
       VALUES ($1,$2,'failed','SOURCE_SCHEMA_CHANGED','missing','rejected','model',false,'auto',now()-interval '2 hours',now())`,
      [randomUUID(), source.id],
    );
    await repairService.maybeRepair(source.id);
    assert.equal((await repairService.list(source.id)).length, 2);
    const both = {...trial, code: trial.code.replace('12 * 60', '60')};
    const reviewed = await policies.preview(both);
    await policies.change({action:'save', trial:both, expectedHash:reviewed.hash,
      expectedRevision:(await policies.get('repair')).revision});
  }
  const before = changed ? 2 : 1;
  await repairService.maybeRepair(source.id);
  for(let i=0;i<200 && (await repairService.list(source.id)).length===before;i++)
    await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal((await repairService.list(source.id)).length,before+1);
  await repairService.close();
});


test('automatic repair retention deletes the expired records, full transcripts and linked usage', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const settings = createLlmSettings(app.settingsStore, createLlmClient());
  assert.equal((await settings.get()).repairRetentionDays, 30);
  await assert.rejects(settings.update({ repairRetentionDays: 0 }), { code: 'INVALID_ARGUMENT' });
  await settings.update({ repairRetentionDays: 45 });
  const reopened = createLlmSettings(app.settingsStore, createLlmClient());
  assert.equal((await reopened.get()).repairRetentionDays, 45);
  await reopened.update({ repairRetentionDays: 30 });
  const store = createRepairStore(app.db);
  const conversations = createConversationStore(app.db);
  const source = await app.engine.saveSource({
    name: 'Retention fixture',
    url: 'https://example.com/feed',
    type: 'custom',
    code: initialCode,
  });
  const ids = new Map<string, { repairId: string; conversationId: string }>();
  for (const [label, trigger, age, kind, running] of [
    ['expired', 'auto', 31, 'auto_repair', false],
    ['new', 'auto', 29, 'auto_repair', false],
    ['running', 'auto', 31, 'auto_repair', true],
    ['manual', 'manual', 31, 'auto_repair', false],
    ['shared', 'auto', 31, 'internal_chat', false],
    ['orphan', null, 31, 'auto_repair', false],
  ] as const) {
    const chat = await conversations.create({ kind, title: label });
    await conversations.append(chat.id, 'assistant', { text: 'Stored repair evidence' });
    if (!running) await conversations.finish(chat.id, 'completed');
    await app.db.query(
      "UPDATE agent_conversations SET created_at=now() - $2::int * interval '24 hours' WHERE id=$1",
      [chat.id, age],
    );
    const repairId = randomUUID();
    if (trigger) await app.db.query(
      `INSERT INTO source_repairs(id,source_id,status,trigger,conversation_id,finished_at)
       VALUES($1,$2,'succeeded',$3,$4,now() - $5::int * interval '24 hours')`,
      [repairId, source.id, trigger, chat.id, age],
    );
    await app.db.query(
      `INSERT INTO ai_model_calls(id,operation_id,module,phase,requested_model,protocol,logical_call_id,attempt,context)
       VALUES($1,$2,'repair','analysis','fixture','responses',$3,1,$4::jsonb)`,
      [randomUUID(), repairId, randomUUID(), JSON.stringify({ conversationId: chat.id })],
    );
    ids.set(label, { repairId, conversationId: chat.id });
  }

  await store.pruneAutomatic((await reopened.get()).repairRetentionDays);
  await store.pruneAutomatic(30);
  for (const [label, { repairId, conversationId }] of ids) {
    const keepChat = !['expired', 'orphan'].includes(label);
    const keepRepair = ['new', 'manual', 'running'].includes(label);
    assert.equal(Boolean(await store.get(repairId)), keepRepair, label);
    assert.equal(Boolean(await conversations.get(conversationId, 10, 0)), keepChat, label);
    assert.equal((await app.db.query('SELECT id FROM agent_messages WHERE conversation_id=$1', [conversationId])).rows.length, Number(keepChat), label);
    assert.equal((await app.db.query('SELECT id FROM ai_model_calls WHERE operation_id=$1', [repairId])).rows.length, Number(keepRepair), label);
  }
  assert.ok(await app.engine.store.getSource(source.id));
});


for (const unavailable of ['source', 'language', 'unicode'] as const) {
  test(
    unavailable === 'unicode'
      ? 'repair terminal diagnostics retain Unicode boundaries and finish the persisted conversation'
      : `repair finalization survives an unavailable optional ${unavailable} read and releases its source`,
    async () => {
      const app = await setup();
      const locks = createLockManager();
      let finishing = false,
        lateSourceReads = 0,
        failedLanguageReads = 0;
      const diagnosis =
        unavailable === 'unicode'
          ? 'x'.repeat(4999) + '😀 Fixture conclusion remains intact.'
          : 'Fixture conclusion remains intact.';
      const errors: unknown[] = [];
      const llm = {
        chat: async () => {
          finishing = true;
          return {
            model: 'fixture',
            content: JSON.stringify({ outcome: 'unfixable', diagnosis }),
          };
        },
      };
      const settings = createLlmSettings(app.settingsStore, llm);
      await settings.update({
        enabled: true,
        endpoint: 'https://model.example',
        model: 'fixture',
        apiKey: 'fixture',
      });
      const source = await app.engine.saveSource({
        name: 'Terminal owner fixture',
        type: 'custom',
        url: 'https://publisher.example',
        code: initialCode,
        enabled: false,
        intervalSeconds: 600,
      });
      await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
      const snapshot = (await app.engine.store.getSource(source.id))!;
      const conversations = createConversationStore(app.db);
      const store = createRepairStore(app.db);
      const engine = {
        ...app.engine,
        store: {
          ...app.engine.store,
          getSource: async (id: string) => {
            if (finishing && unavailable === 'source') {
              lateSourceReads++;
              throw Error('private fixture final source read');
            }
            return app.engine.store.getSource(id);
          },
        },
      };
      const repair = createRepairFixture({
        engine,
        locks,
        store,
        settings,
        llm,
        conversations,
        settingsStore: {
          ...app.settingsStore,
          get: async (key: string) => {
            if (
              finishing &&
              unavailable === 'language' &&
              key === 'ui_language'
            ) {
              failedLanguageReads++;
              throw Error('private fixture language read');
            }
            return app.settingsStore.get(key);
          },
        },
        onError: (error) => errors.push(error),
      });
      try {
        const result = await repair.repair(source.id);
        assert.equal(result.status, 'unfixable');
        if (unavailable === 'unicode')
          assert.equal(result.diagnosis, 'x'.repeat(4999));
        else
          assert.match(
            result.diagnosis ?? '',
            /Fixture conclusion remains intact/,
          );
        assert.equal(result.diagnosis?.isWellFormed(), true);
        assert.doesNotMatch(JSON.stringify(result), /private fixture/);
        assert.equal(result.sourceUpdatedAt, snapshot.updatedAt);
        assert.equal((await store.get(result.id))?.status, 'unfixable');
        assert.equal(locks.has(`source:${source.id}`), false);
        const history = await conversations.get(result.conversationId!, 100, 0);
        assert.equal(history?.status, 'completed');
        assert.match(JSON.stringify(history), /data-repair-result/);
        assert.equal(
          lateSourceReads,
          0,
          'The owned revision does not require a post-result source read.',
        );
        assert.equal(failedLanguageReads, unavailable === 'language' ? 1 : 0);
        assert.equal(errors.length, unavailable === 'language' ? 1 : 0);
      } finally {
        await repair.close();
        assert.equal(locks.has(`source:${source.id}`), false);
        await app.db.close();
      }
    },
  );
}

test('an owner repair policy may change the timing but never override credentials or access gates',async t=>{
  const {createPolicies}=await import('../src/policies/service.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const app=await setup();
  const policies=createPolicies(app.settingsStore,fixtureExecute,fixturePolicy);
  const llm={chat:async()=>({model:'fixture',content:JSON.stringify({outcome:'unfixable',diagnosis:'No change'})})};
  const settings=createLlmSettings(app.settingsStore,llm);
  await settings.update({enabled:true,autoRepair:true,endpoint:'https://models.example',model:'fixture'});
  const service=createRepairService({engine:app.engine,store:createRepairStore(app.db),settings,policies,llm});
  t.after(async()=>{await service.close();await app.db.close();});
  const source=async(code:string)=>{
    const item=await app.engine.saveSource({name:code,type:'custom',url:'https://example.com/'+code,code:initialCode,enabled:true});
    await addRun(app,item.id,'failed',code,10);
    return item;
  };
  const a=await source('SOURCE_SCHEMA_CHANGED');
  const b=await source('SOURCE_CAPTCHA_REQUIRED');
  await service.maybeRepair(a.id);
  assert.equal((await service.list(a.id)).length,0);
  const trial={id:'repair',sample:(await policies.get('repair')).sample,code:'export default function decide(){return true}'};
  const {hash}=await policies.preview(trial);
  await policies.change({action:'save',trial,expectedRevision:null,expectedHash:hash});
  await service.maybeRepair(b.id);
  assert.equal((await service.list(b.id)).length,0);
  await service.maybeRepair(a.id);
  for(let i=0;i<200 && !(await service.list(a.id)).length;i++)
    await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal((await service.list(a.id)).length,1);
});

for (const action of ['hold', 'stop', 'pause'] as const)
  test(
    'editable repair flow retains scope and records its decision: ' + action,
    async (t) => {
      const { createPolicies } = await import('../src/policies/service.ts');
      const { fixtureExecute } = await import('@omniweaver/runtime/testing');
      const app = await setup();
      const source = await app.engine.saveSource({
        name: 'Flow fixture',
        type: 'custom',
        url: 'https://publisher.example/',
        code: initialCode,
        enabled: false,
      });
      await addRun(app, source.id, 'failed', 'SOURCE_SCHEMA_CHANGED', 1);
      const policies = createPolicies(app.settingsStore, fixtureExecute, fixturePolicy);
      const { code, sample } = await policies.get('repair-flow');
      const trial = {
        id: 'repair-flow',
        sample,
        code: code
          .replace('tools: input.availableTools', 'tools: []')
          .replace(
            "return { action: 'verify' }",
            action === 'hold'
              ? "return { action: 'hold' }"
              : "return { action: 'verify' }",
          )
          .replace("action: 'revise'", "action: 'stop'")
          .replace(
            'investigate: true',
            'investigate: ' + String(action !== 'pause'),
          ),
      };
      const { hash } = await policies.preview(trial);
      const { revision } = await policies.change({
        action: 'save',
        trial,
        expectedHash: hash,
        expectedRevision: null,
      });
      let calls = 0,
        reviews = 0;
      const llm = {
        chat: async (
          input: import('../src/ai/llm/client.ts').LlmChatRequest,
        ) => {
          if (
            input.tools?.some(
              (tool) => tool.function.name === 'record_collector_review',
            )
          ) {
            reviews++;
            return {
              model: 'fixture',
              content: JSON.stringify({
                verdict: 'fail',
                reason: 'Synthetic independent rejection',
              }),
            };
          }
          calls++;
          assert.equal(input.tools?.length ?? 0, 0);
          if (action === 'hold')
            await policies.change({
              action: 'reset',
              id: 'repair-flow',
              expectedRevision: revision,
            });
          return {
            model: 'fixture',
            content: JSON.stringify({
              outcome: 'candidate',
              code: repairedCode,
              diagnosis: 'Check this change.',
            }),
          };
        },
      };
      const settings = createLlmSettings(app.settingsStore, llm);
      await settings.update({
        enabled: true,
        endpoint: 'https://models.example',
        model: 'fixture',
      });
      const tools = createPlatformTools({
        engine: app.engine,
        settings: app.settingsStore,
      } as PlatformServices);
      const repair = createRepairService({
        engine: app.engine,
        store: createRepairStore(app.db),
        settings,
        llm,
        policies,
        tools: () => tools,
      });
      t.after(async () => {
        await repair.close();
        await app.db.close();
      });
      const result = await repair.repair(source.id);
      assert.equal(result.report?.flow?.revision, revision);
      assert.equal(
        result.status,
        action === 'stop' ? 'unfixable' : 'needs_user',
      );
      assert.equal(calls, action === 'pause' ? 0 : 1);
      assert.equal(reviews, action === 'stop' ? 1 : 0);
      assert.deepEqual(
        result.report?.flow?.decisions,
        action === 'stop'
          ? ['collector:verify', 'collector:stop']
          : action === 'hold'
            ? ['collector:hold']
            : [],
      );
      assert.equal(result.committed, false);
      assert.equal((await app.store.getSource(source.id))?.code, initialCode);
    },
  );

test('repair history reads a complete second page with the same order as the first', async t=>{
  const app=await setup();
  t.after(()=>app.db.close());
  const source=await app.engine.saveSource({name:'History fixture',type:'custom',url:'https://example.com/',code:initialCode,enabled:false,intervalSeconds:600});
  const store=createRepairStore(app.db);
  const llm=createLlmClient();
  const repair=createRepairService({engine:app.engine,store,settings:createLlmSettings(app.settingsStore,llm),llm});
  t.after(()=>repair.close());
  for(let i=0;i<5;i++) await store.finish({id:randomUUID(),sourceId:source.id,status:'failed',failureCode:'SOURCE_SCHEMA_CHANGED',failureMessage:'capture',diagnosis:'Synthetic record',model:'fixture',committed:false});
  const tools=createPlatformTools({repair} as PlatformServices);
  const all=await repair.list(source.id,5);
  const page=await tools.invoke('repairs_list',{sourceId:source.id,limit:2,offset:2}) as {items:{id:string}[]};
  assert.deepEqual(page.items.map(item=>item.id),all.slice(2,4).map(item=>item.id));
});

test('an editable repair plan can hold a passing proxy preview before any write and limit evidence before model work', async t=>{
  const {createPolicies}=await import('../src/policies/service.ts');
  const {fixtureExecute}=await import('@omniweaver/runtime/testing');
  const app=await setup();
  const policies=createPolicies(app.settingsStore,fixtureExecute,fixturePolicy);
  const {code,sample,declarations}=await policies.get('repair-flow');
  assert.ok(declarations.includes('proxyPreview'));
  const save=async(next:string)=>{
    const trial={id:'repair-flow',code:next,sample};
    const {hash}=await policies.preview(trial);
    await policies.change({action:'save',trial,expectedHash:hash,expectedRevision:(await policies.get('repair-flow')).revision});
  };
  let calls=0,reads=0;
  const llm={chat:async()=>{
    calls++;
    return {model:'fixture',content:JSON.stringify({outcome:'unfixable',diagnosis:'No further evidence'})};
  }};
  const settings=createLlmSettings(app.settingsStore,llm);
  await settings.update({endpoint:'https://models.example',model:'fixture',enabled:true});
  const source=await app.engine.saveSource({name:'Route',url:'https://example.org/',type:'custom',enabled:false,code:initialCode});
  await addRun(app,source.id,'failed','SOURCE_UNKNOWN',1);
  const repair=createRepairService({
    policies,engine:{...app.engine,store:{...app.engine.store,listItems:async(...args)=>{reads++;return app.engine.store.listItems(...args);}}},
    store:createRepairStore(app.db),settings,llm,proxyProvider:async()=> 'http://127.0.0.1:7890',
  });
  t.after(async()=>{await repair.close();await app.db.close();});
  await save(code.replace("proxyPreview: 'verify'","proxyPreview: 'hold'"));
  const held=await repair.repair(source.id);
  assert.equal(held.status,'needs_user');
  assert.deepEqual(held.report?.flow?.decisions,['proxy:hold']);
  assert.equal(held.committed,false);
  assert.equal((await app.store.getSource(source.id))!.useProxy,false);
  assert.equal(calls,0);
  assert.equal(reads,0);
  await save(code.replace('checks: input.availableChecks','checks: []').replace('recentItems: 5','recentItems: 0').replace('siteLessons: 4','siteLessons: 0'));
  assert.equal((await repair.repair(source.id)).status,'unfixable');
  assert.equal(calls,1);
  assert.equal(reads,0);
  await assert.rejects(policies.preview({id:'repair-flow',sample,code:code.replace('recentItems: 5','recentItems: 6')}),{code:'POLICY_INVALID'});
});
