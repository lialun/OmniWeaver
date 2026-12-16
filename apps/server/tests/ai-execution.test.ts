import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeRepair } from '../applications/repair/host/agent.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import type { LlmChatRequest, LlmToolCall } from '../src/ai/llm/client.ts';
import type { LlmSettingsPrivate } from '../src/ai/llm/settings.ts';
import { redact } from '../src/ai/redaction.ts';
const settings: LlmSettingsPrivate = {
  endpoint: 'https://model.example',
  model: 'fixture',
  hasApiKey: true,
  enabled: true,
  autoRepair: false,
  contextTokens: 0,
  headers: '',
  timeoutSeconds: 10,
};

test('repair permits only selected-source previews and never grants config or account overrides', async()=>{
  const tools=createPlatformTools({} as PlatformServices);const invoked:unknown[]=[];
  tools.invoke=async(name,args)=>{invoked.push({name,args});return {itemCount:0,logs:'verified diagnostic result'};};
  let round=0;const messages:LlmChatRequest['messages']=[];
  await proposeRepair({settings,sourceId:'target',repairId:'scoped-preview',tools,messages,deadline:Date.now()+10000,llm:{chat:async()=>{
    if(round++===0)return {model:'fixture',content:'',toolCalls:[
      {id:'foreign',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'other',overrides:{code:'export default ()=>[]'}})}},
      {id:'account',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'target',overrides:{code:'export default ()=>[]',auth:null}})}},
      {id:'new',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({input:{name:'other',code:'export default ()=>[]'}})}},
      {id:'valid',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'target',overrides:{code:'export default ()=>[]'}})}},
    ]};
    return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":"已取得预览证据，未保存诊断代码。"}'};
  }}});
  assert.equal(invoked.length,1);assert.equal(messages.filter(m=>m.role==='tool'&&m.content.includes('REPAIR_SCOPE_DENIED')).length,3);
});

test('repair can inspect public migration evidence and preview an entry while pinning its route and credential origin', async () => {
  const tools = createPlatformTools({} as PlatformServices);
  const invoked: Array<{name:string;args:unknown}> = [];
  tools.invoke = async (name,args) => { invoked.push({name,args});return {title:'Official channel',links:[]}; };
  const messages: LlmChatRequest['messages'] = [];
  let round = 0;
  await proposeRepair({settings,sourceId:'target',sourceUrl:'https://publisher.example/old',authBound:true,repairId:'entry-preview',tools,messages,deadline:Date.now()+10000,llm:{chat:async request=>{
    if(round++ === 0){
      assert.ok(request.tools?.some(t=>t.function.name==='research_open_page'));
      return {model:'fixture',content:'',toolCalls:[
        {id:'read',type:'function',function:{name:'research_open_page',arguments:JSON.stringify({url:'https://publisher.example/',purpose:'Verify the official feed link',transport:'http',useProxy:true})}},
        {id:'valid',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'target',overrides:{url:'https://publisher.example/current.xml'}})}},
        {id:'auth-origin',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'target',overrides:{url:'https://other.example/feed'}})}},
        {id:'scheme',type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'target',overrides:{url:'file:///private'}})}},
      ]};
    }
    return {model:'fixture',content:'{"outcome":"needs_user","diagnosis":"Official origin migration needs platform account verification."}'};
  }}});
  assert.deepEqual(invoked.map(x=>x.name),['research_open_page','sources_preview']);
  assert.equal((invoked[0]!.args as {useProxy:boolean}).useProxy,false);
  assert.equal(messages.filter(m=>m.role==='tool'&&m.content.includes('REPAIR_SCOPE_DENIED')).length,2);
});

test('URL-only repair preserves the collector and refuses credential-bound cross-origin commits', async () => {
  const base={settings,sourceId:'target',sourceCode:'export default async()=>[]',sourceUrl:'https://publisher.example/old',repairId:'entry-only',deadline:Date.now()+10000};
  const llm={chat:async()=>({model:'fixture',content:JSON.stringify({outcome:'candidate',url:'https://new-publisher.example/feed.xml',diagnosis:'Official publisher identity and overlapping GUIDs verified.'})})};
  const result=await proposeRepair({...base,messages:[],llm});
  assert.equal(result.result.outcome,'candidate');
  if(result.result.outcome==='candidate'){
    assert.equal(result.result.code,base.sourceCode);
    assert.equal(result.result.url,'https://new-publisher.example/feed.xml');
  }
  await assert.rejects(proposeRepair({...base,messages:[],authBound:true,llm}),{code:'REPAIR_SCOPE_DENIED'});
  let correction=0;
  await proposeRepair({...base,messages:[],llm:{chat:async request=>{
    if(correction++===0)return {model:'fixture',content:'{"outcome":"candidate","url":"invalid-entry","diagnosis":"Proposal"}'};
    assert.match(request.messages.at(-2)!.content,/url \(invalid_format\)|url \(custom\)/);
    return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":"The proposed entry was not a valid public URL."}'};
  }}});
});

test('complete source snapshots avoid redundant lookups while specialist guidance remains scoped and available', async () => {
  const tools=createPlatformTools({} as PlatformServices);const invoked:string[]=[];
  tools.invoke=async(name)=>{invoked.push(name);return {id:'omniweaver-overview',path:'references/research.md',content:'Full migration guidance'};};
  const messages:LlmChatRequest['messages']=[];let round=0;
  await proposeRepair({settings,sourceId:'target',sourceContextComplete:true,sourceCode:'export default async()=>[]',sourceUrl:'https://publisher.example/',repairId:'scoped-context',messages,tools,deadline:Date.now()+10000,llm:{chat:async request=>{
    if(round++===0){assert.ok(!request.tools?.some(t=>t.function.name==='sources_get'));assert.ok(request.tools?.some(t=>t.function.name==='skills_read'));
      return {model:'fixture',content:'',toolCalls:[
        {id:'duplicate',type:'function',function:{name:'sources_get',arguments:JSON.stringify({id:'target',includeCode:true})}},
        {id:'method',type:'function',function:{name:'skills_read',arguments:JSON.stringify({id:'omniweaver-overview',path:'references/research.md'})}},
        {id:'management',type:'function',function:{name:'skills_read',arguments:JSON.stringify({id:'omniweaver-source-auth',path:'SKILL.md'})}},
      ]};}
    return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":"Full official migration guidance checked; no destination verified."}'};
  }}});
  assert.deepEqual(invoked,['skills_read']);assert.ok(messages.some(m=>m.role==='tool'&&m.content.includes('Full migration guidance')));
  assert.ok(messages.some(m=>m.role==='tool'&&m.content.includes('REPAIR_CONTEXT_ALREADY_PROVIDED')));
  assert.ok(messages.some(m=>m.role==='tool'&&m.content.includes('REPAIR_SCOPE_DENIED')));
});

test('a length-limited empty response can continue once without losing research access or its deadline', async () => {
  const tools=createPlatformTools({} as PlatformServices);let reads=0;let round=0;
  tools.invoke=async()=>{reads++;return {title:'Verified official feed',links:[]};};
  const result=await proposeRepair({settings,sourceId:'target',repairId:'empty-output',messages:[],tools,deadline:Date.now()+10000,llm:{chat:async request=>{
    if(round++===0){assert.equal(request.maxTokens,undefined);return {model:'fixture',content:'',finishReason:'length',reasoningContent:'private continuation'};}
    if(round===2){assert.equal(request.maxTokens,16384);assert.ok(request.tools?.length);return {model:'fixture',content:'',toolCalls:[{id:'read',type:'function',function:{name:'research_open_page',arguments:JSON.stringify({url:'https://publisher.example/',purpose:'Verify migration'})}}]};}
    return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":"Official page checked; no verified replacement feed was found."}'};
  }}});
  assert.equal(result.result.outcome,'unfixable');assert.equal(reads,1);
  round=0;
  await assert.rejects(proposeRepair({settings,sourceId:'target',repairId:'empty-repeated',messages:[],deadline:Date.now()+10000,llm:{chat:async()=>{round++;return {model:'fixture',content:'',finishReason:'length'};}}}),{code:'REPAIR_OUTPUT_INVALID'});
  assert.equal(round,3);
});

test('a complete fenced JSON result is accepted and schema correction names fields without publishing response values', async()=>{
  let calls=0;
  const base={settings,sourceId:'target',repairId:'format',messages:[],deadline:Date.now()+10000};
  const fenced=await proposeRepair({...base,llm:{chat:async()=>{calls++;return {model:'fixture',content:'```json\n{"outcome":"unfixable","diagnosis":"## 结论\\n\\n已确认资源不存在，未恢复采集。"}\n```'};}}});
  assert.equal(fenced.result.outcome,'unfixable'); assert.equal(calls,1);
  calls=0;const progress:unknown[]=[];
  await proposeRepair({...base,messages:[],onProgress:async event=>{progress.push(event);},llm:{chat:async request=>{
    if(++calls===1)return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":{"private":"do-not-publish"}}'};
    assert.match(request.messages.at(-2)!.content,/diagnosis \(invalid_type\)/);
    return {model:'fixture',content:'{"outcome":"unfixable","diagnosis":"已取得证据，建议维护者检查资源迁移。"}'};
  }}});
  assert.equal(calls,2);assert.doesNotMatch(JSON.stringify(progress),/do-not-publish/);
});

test('exact repair edits preserve a large collector and reject ambiguous matches without a save', async () => {
  const original = '// unrelated code\n'.repeat(6000) + "export default async () => [{externalId:'original'}];";
  const result = await proposeRepair({
    llm: {chat: async()=>({model:'fixture',content:JSON.stringify({outcome:'candidate',diagnosis:'## 结论\n\n已确认字段映射变化。',edits:[{oldText:"externalId:'original'",newText:"externalId:'fixed'"}]})})},
    settings,sourceId:'target',sourceCode:original,repairId:'edits',messages:[],deadline:Date.now()+10000,
  });
  assert.equal(result.result.outcome,'candidate');
  if (result.result.outcome==='candidate') assert.equal(result.result.code,original.replace("externalId:'original'","externalId:'fixed'"));
  let calls=0;
  await assert.rejects(proposeRepair({
    llm:{chat:async()=>{calls++;return {model:'fixture',content:JSON.stringify({outcome:'candidate',diagnosis:'fix',edits:[{oldText:'same',newText:'changed'}]})};}},
    settings,sourceId:'target',sourceCode:'same same',repairId:'bad-edits',messages:[],deadline:Date.now()+10000,
  }), {code:'REPAIR_PATCH_INVALID'});
  assert.equal(calls,2);
});

test('automatic repair refuses writes and another source even if the model fabricates calls', async () => {
  let touched = false;
  let round = 0;
  const tools = createPlatformTools({
    sources: {
      get: async () => {
        touched = true;
        throw new Error('must not run');
      },
    },
  } as unknown as PlatformServices);
  const messages: LlmChatRequest['messages'] = [];
  const result = await proposeRepair({
    llm: {
      async chat() {
        if (round++ === 0)
          return {
            content: '',
            model: 'fixture',
            toolCalls: [
              {
                id: '1',
                type: 'function',
                function: {
                  name: 'sources_delete',
                  arguments: '{"id":"other"}',
                },
              },
              {
                id: '2',
                type: 'function',
                function: { name: 'sources_get', arguments: '{"id":"other"}' },
              },
            ],
          };
        return {
          model: 'fixture',
          content: '{"outcome":"unfixable","diagnosis":"needs evidence"}',
        };
      },
    },
    settings,
    sourceId: 'target',
    repairId: 'fixture',
    messages,
    tools,
    deadline: Date.now() + 10000,
  });
  assert.equal(touched, false);
  assert.equal(result.result.outcome, 'unfixable');
  assert.match(
    messages
      .filter((m) => m.role === 'tool')
      .map((m) => m.content)
      .join(),
    /REPAIR_TOOL_NOT_ALLOWED/,
  );
  assert.match(
    messages
      .filter((m) => m.role === 'tool')
      .map((m) => m.content)
      .join(),
    /REPAIR_SCOPE_DENIED/,
  );
});
test('malformed candidate and expired repair deadline cannot reach save', async () => {
  const input = {
    llm: {
      async chat() {
        return { model: 'fixture', content: '```ts\nexport default 1\n```' };
      },
    },
    settings,
    sourceId: 'target',
    repairId: 'fixture',
    messages: [] as LlmChatRequest['messages'],
    deadline: Date.now() + 10000,
  };
  await assert.rejects(proposeRepair(input), /Repair must return/);
  await assert.rejects(
    proposeRepair({ ...input, deadline: 0 }),
    /REPAIR_TIMEOUT/,
  );
});

test('repair advertises anonymous browser parameters, pins its route and denies foreign page evaluation', async () => {
  const tools = createPlatformTools({} as PlatformServices);
  const invoked: Array<{ name: string; args: unknown }> = [];
  tools.invoke = async (name, args) => {
    invoked.push({ name, args });
    return { sessionId: 'owned-page' };
  };
  let round = 0;
  const messages: LlmChatRequest['messages'] = [];
  await proposeRepair({
    settings,
    sourceId: 'target',
    repairId: 'fixture',
    messages,
    tools,
    useProxy: true,
    deadline: Date.now() + 10000,
    llm: {
      async chat(request) {
        const definition = request.tools?.find(
          (t) => t.function.name === 'browser_session_open',
        )?.function.parameters;
        assert.ok(definition);
        assert.equal('sourceId' in (definition.properties as object), false);
        assert.equal('useProxy' in (definition.properties as object), false);
        if (++round === 1)
          return {
            model: 'fixture',
            content: '',
            toolCalls: [
              {
                id: 'open',
                type: 'function',
                function: {
                  name: 'browser_session_open',
                  arguments: '{"url":"https://example.com/"}',
                },
              },
              {
                id: 'foreign',
                type: 'function',
                function: {
                  name: 'browser_evaluate',
                  arguments:
                    '{"sessionId":"foreign-page","expression":"document.title"}',
                },
              },
            ],
          };
        return {
          model: 'fixture',
          content: '{"outcome":"unfixable","diagnosis":"Need more evidence"}',
        };
      },
    },
  });
  assert.deepEqual(invoked[0], {
    name: 'browser_session_open',
    args: { url: 'https://example.com/', useProxy: true },
  });
  assert.ok(
    messages.some(
      (m) => m.role === 'tool' && m.content.includes('REPAIR_SCOPE_DENIED'),
    ),
  );
  assert.equal(
    invoked.some((c) => c.name === 'browser_evaluate'),
    false,
  );
  const general = tools
    .definitions()
    .find((t) => t.name === 'browser_session_open')!;
  assert.ok(
    'sourceId' in (general.inputSchema.properties as object),
    'repair scoping must not mutate the shared registry',
  );
});

test('repair reserves a conclusion turn before research consumes the wall clock', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const deadline = now + 600000;
  let rounds = 0;
  const tools = createPlatformTools({} as PlatformServices);
  tools.invoke = async () => {
    now = deadline - 50000;
    return { evidence: true };
  };
  const result = await proposeRepair({
    settings: { ...settings, timeoutSeconds: 300 },
    sourceId: 'target',
    repairId: 'fixture',
    messages: [],
    tools,
    deadline,
    llm: {
      async chat(request) {
        if (++rounds === 1) {
          assert.equal(request.timeoutMs, 300000);
          return {
            model: 'fixture',
            content: '',
            toolCalls: [researchCall('1')],
          };
        }
        assert.equal(request.toolChoice, 'none');
        assert.equal(request.timeoutMs, 50000);
        return {
          model: 'fixture',
          content: '{"outcome":"unfixable","diagnosis":"Missing evidence"}',
        };
      },
    },
  });
  assert.equal(rounds, 2);
  assert.equal(result.result.outcome, 'unfixable');
});

function researchCall(id: string): LlmToolCall {
  return {
    id,
    type: 'function',
    function: { name: 'sources_get', arguments: '{"id":"target"}' },
  };
}

test('repair may continue beyond the former call cap while collecting new evidence', async () => {
  let calls = 0;
  let rounds = 0;
  const messages: LlmChatRequest['messages'] = [];
  const tools = createPlatformTools({} as PlatformServices);
  tools.invoke = async () => ({ evidence: ++calls });
  const result = await proposeRepair({
    llm: {
      async chat(request) {
        rounds++;
        assert.equal(request.headers, '{"x-channel":"fixture"}');
        assert.ok(request.timeoutMs! <= 10000);
        assert.match(request.messages.at(-1)!.content, /sourceId=target/);
        if (rounds <= 10)
          return {
            model: 'fixture',
            content: '',
            toolCalls: [researchCall(String(rounds))],
          };
        assert.ok(request.tools?.length);
        assert.equal(calls, 10);
        assert.equal(
          request.messages.filter((m) => m.role === 'tool').length,
          10,
        );
        return {
          model: 'fixture',
          content: JSON.stringify({
            outcome: 'candidate',
            diagnosis: 'Verified evidence',
            code: 'export default async () => [];',
          }),
        };
      },
    },
    settings: { ...settings, headers: '{"x-channel":"fixture"}' },
    sourceId: 'target',
    repairId: 'fixture',
    messages,
    tools,
    deadline: Date.now() + 10000,
  });
  assert.equal(rounds, 11);
  assert.equal(result.result.outcome, 'candidate');
});

test('repair completes a useful batch beyond eight calls and retains telemetry across revisions', async () => {
  let calls = 0;
  const budget = { calls: 0 };
  const messages: LlmChatRequest['messages'] = [];
  const tools = createPlatformTools({} as PlatformServices);
  tools.invoke = async () => ({ evidence: ++calls });
  let rounds = 0;
  const input = {
    llm: {
      async chat(request: LlmChatRequest) {
        rounds++;
        if (rounds === 1)
          return {
            model: 'fixture',
            content: '',
            toolCalls: Array.from({ length: 10 }, (_, i) =>
              researchCall(String(i)),
            ),
          };
        assert.equal(request.toolChoice, 'auto');
        assert.ok(request.tools?.length);
        const outputs = request.messages.filter((m) => m.role === 'tool');
        assert.equal(
          outputs.length,
          10,
          'every call must have a result before finalization',
        );
        assert.equal(
          outputs.filter(
            (m) => JSON.parse(m.content).error === 'REPAIR_TOOL_LIMIT',
          ).length,
          0,
        );
        return {
          model: 'fixture',
          content:
            '{"outcome":"unfixable","diagnosis":"Missing upstream evidence"}',
        };
      },
    },
    settings,
    sourceId: 'target',
    repairId: 'fixture',
    messages,
    tools,
    deadline: Date.now() + 10000,
    researchBudget: budget,
  };
  assert.equal((await proposeRepair(input)).result.outcome, 'unfixable');
  assert.equal(budget.calls, 10);
  assert.equal(calls, 10);
  // A host preview revision retains actual call accounting.
  await proposeRepair(input);
  assert.equal(rounds, 3);
  assert.equal(calls, 10);
});

test('repair corrects malformed or incomplete output once without reopening research', async () => {
  for (const malformed of [
    '```json\n{}\n```',
    '{"outcome":"candidate","diagnosis":"missing code"}',
  ]) {
    let rounds = 0;
    const result = await proposeRepair({
      llm: {
        async chat(request) {
          if (++rounds === 1) return { model: 'fixture', content: malformed };
          assert.equal(request.toolChoice, 'none');
          assert.equal(request.tools, undefined);
          assert.ok(
            request.messages.some(
              (m) => m.role === 'assistant' && m.content === malformed,
            ),
          );
          return {
            model: 'fixture',
            content:
              '{"outcome":"needs_user","diagnosis":"Need current upstream evidence"}',
          };
        },
      },
      settings,
      sourceId: 'target',
      repairId: 'fixture',
      messages: [],
      deadline: Date.now() + 10000,
    });
    assert.equal(rounds, 2);
    assert.equal(result.result.outcome, 'needs_user');
  }
});

test('a model ignoring disabled research tools cannot execute extra calls and browsers are closed', async () => {
  const events: string[] = [];
  const tools = createPlatformTools({} as PlatformServices);
  tools.invoke = async (name) => {
    events.push(name);
    return { sessionId: 'owned' };
  };
  const budget = { calls: 7 };
  let rounds = 0;
  await assert.rejects(
    proposeRepair({
      llm: {
        async chat() {
          return {
            model: 'fixture',
            content: '',
            toolCalls: [
              {
                id: String(++rounds),
                type: 'function',
                function: { name: 'browser_session_open', arguments: '{}' },
              },
            ],
          };
        },
      },
      settings,
      sourceId: 'target',
      repairId: 'fixture',
      messages: [],
      tools,
      deadline: Date.now() + 10000,
      researchBudget: budget,
    }),
    { code: 'REPAIR_OUTPUT_INVALID' },
  );
  assert.equal(rounds, 4);
  assert.equal(budget.calls, 10);
  assert.deepEqual(events, ['browser_session_open', 'browser_session_open', 'browser_session_open', 'browser_session_close']);
});
test('internal tools validate input before accessing a service and group every declared tool', async () => {
  const tools = createPlatformTools({} as PlatformServices);
  await assert.rejects(
    tools.invoke('sources_get', { id: 'not-a-uuid' }),
    /工具参数/,
  );
  await assert.rejects(
    tools.invoke('sources_delete', { id: 'not-a-uuid' }),
    /工具参数/,
  );
  const names = tools
    .definitions()
    .map((t) => t.name)
    .sort();
  assert.deepEqual(
    tools
      .groups()
      .flatMap((g) => g.tools)
      .sort(),
    names,
  );
  assert.equal(names.includes('roles_list'), false);
});
test('settings_get returns the public language shape that its output schema declares', async () => {
  const tools = createPlatformTools({
    settings: {
      async get(key: string) {
        return key === 'ui_language' ? 'en' : undefined;
      },
      async set() {},
    },
    llmSettings: {
      async get() {
        return { endpoint: 'https://model.example', model: 'fixture' };
      },
    },
  } as unknown as PlatformServices);
  const language = async (name: string, input: unknown) =>
    (
      (await tools.call(name, input)).value as {
        language: { code: string; explicit: boolean };
      }
    ).language;
  assert.deepEqual(await language('settings_get', {}), {
    code: 'en',
    explicit: true,
  });
  assert.deepEqual(
    await language('settings_language_set', { language: 'zh' }),
    {
      code: 'zh',
      explicit: true,
    },
  );
});

test('conversation redaction removes structured secrets and model API keys', () => {
  assert.equal(redact('https://media.example/download?code=private-signed-code&width=100'), 'https://media.example/download?code=[redacted]&width=100');
  assert.deepEqual(
    redact(
      {
        values: { token: 'private' },
        text: 'Bearer private',
        message: 'model-secret',
      },
      ['model-secret'],
    ),
    { values: '[redacted]', text: 'Bearer [redacted]', message: '[redacted]' },
  );
});

test('repair deduplicates identical large reads without caching execution or losing changed evidence', async () => {
  const tools = createPlatformTools({} as PlatformServices);
  const body = 'Full original evidence. '.repeat(300);
  let reads = 0;
  tools.invoke = async () => ({ content: body, revision: ++reads < 3 ? 1 : 2 });
  const messages: LlmChatRequest['messages'] = [];
  const observed: unknown[] = [];
  let round = 0;
  await proposeRepair({ settings, sourceId: 'target', repairId: 'duplicate-evidence', tools, messages,
    deadline: Date.now() + 10000,
    onProgress: async event => { if (event.type === 'tool-result') observed.push(event.output); },
    llm: { chat: async () => ++round <= 3
      ? { model: 'fixture', content: '', toolCalls: [{ id: `read-${round}`, type: 'function', function: {
          name: 'items_list', arguments: JSON.stringify({sourceId:'target'}),
        } }] }
      : { model: 'fixture', content: JSON.stringify({outcome:'unfixable',diagnosis:'Evidence retained.'}) } },
  });
  assert.equal(reads, 3);
  const results = messages.filter(m => m.role === 'tool').map(m => m.content);
  assert.ok(results[0]!.includes(body));
  assert.deepEqual(JSON.parse(results[1]!), {unchanged:true,evidenceToolCallId:'read-1',message:'Fresh read returned exactly the same result. Use the complete evidence in that earlier tool response.'});
  assert.ok(results[2]!.includes(body));
  assert.equal(JSON.parse(results[2]!).revision, 2);
  assert.equal((observed[1] as {content:string}).content, body);
});

test('repair retains repeated action results and failed reads in full', async () => {
  const tools = createPlatformTools({} as PlatformServices);
  const detail = 'Diagnostic detail. '.repeat(100);
  tools.invoke = async name => name === 'items_list' ? {error:'UPSTREAM_FAILED',message:detail} : {logs:detail};
  const messages: LlmChatRequest['messages'] = [];
  let round = 0;
  await proposeRepair({settings,sourceId:'target',repairId:'non-read-evidence',tools,messages,deadline:Date.now()+10000,
    llm:{chat:async()=>++round<=2 ? {model:'fixture',content:'',toolCalls:[
      {id:`failure-${round}`,type:'function',function:{name:'items_list',arguments:JSON.stringify({sourceId:'target'})}},
      {id:`action-${round}`,type:'function',function:{name:'sources_preview',arguments:JSON.stringify({id:'target',overrides:{code:'export default async()=>[]'}})}},
    ]} : {model:'fixture',content:JSON.stringify({outcome:'unfixable',diagnosis:'Unresolved upstream failure.'})}},
  });
  const results = messages.filter(m=>m.role==='tool');
  assert.equal(results.length,4);
  assert.ok(results.every(m=>m.content.includes(detail)));
});

test('alternating already-seen read evidence closes research instead of starting another loop', async () => {
  const tools=createPlatformTools({} as PlatformServices);
  tools.invoke=async(_name,args)=>({content:JSON.stringify(args)});
  let rounds=0;
  await proposeRepair({settings,sourceId:'target',repairId:'alternating-reads',tools,messages:[],deadline:Date.now()+10000,llm:{chat:async request=>{
    if (request.toolChoice==='none') {assert.equal(rounds,4);return {model:'fixture',content:JSON.stringify({outcome:'unfixable',diagnosis:'No new evidence.'})};}
    assert.ok(rounds<4,'repeated evidence must close research');
    return {model:'fixture',content:'',toolCalls:[{id:`read-${rounds}`,type:'function',function:{name:'items_list',arguments:JSON.stringify({sourceId:'target',limit:++rounds%2+1})}}]};
  }}});
});

test('a repair method narrows actual dispatch even if the model asks for a hidden tool or a method lists an unavailable operation', async () => {
  const tools = createPlatformTools({} as PlatformServices);
  const reached: string[] = [];
  tools.invoke = async name => { reached.push(name); return {}; };
  const messages: LlmChatRequest['messages'] = [];
  await proposeRepair({
    settings, sourceId: 'target', repairId: 'limited', tools, messages,
    permittedTools: ['platform_contract', 'tasks_delete'],
    deadline: Date.now() + 10000,
    llm: {chat: async request => {
      if (messages.length) return {model:'fixture',content:JSON.stringify({outcome:'unfixable',diagnosis:'No change'})};
      assert.deepEqual(request.tools?.map(t=>t.function.name), ['platform_contract']);
      const calls:LlmToolCall[]=['sources_preview','tasks_delete','platform_contract'].map(name=>({
        id:name,type:'function',function:{name,arguments:'{}'},
      }));
      return {model:'fixture',content:'',toolCalls:calls};
    }},
  });
  assert.deepEqual(reached,['platform_contract']);
  assert.equal(messages.filter(m=>m.role==='tool' && m.content.includes('REPAIR_TOOL_NOT_ALLOWED')).length,2);
});
