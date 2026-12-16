import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { createRepairStore } from '../src/persistence/repair-store.ts';
import { setup } from './helpers.ts';
import { createAiUsageService } from '../src/ai/usage.ts';
import { usageTokens } from '../src/ai/llm/usage.ts';

test('live turn updates retain identity and concurrent events retain unique ordered sequences', async () => {
  const app = await setup();
  try {
    const store = createConversationStore(app.db);
    const conversation = await store.create({
      kind: 'internal_chat',
      title: 'Fixture',
    });
    const id = randomUUID();
    await store.upsert(
      conversation.id,
      'assistant',
      {
        uiMessage: {
          id,
          role: 'assistant',
          parts: [],
          metadata: { status: 'running' },
        },
      },
      id,
    );
    await store.upsert(
      conversation.id,
      'assistant',
      {
        uiMessage: {
          id,
          role: 'assistant',
          parts: [{ type: 'text', text: 'Complete' }],
          metadata: { status: 'completed' },
        },
      },
      id,
    );
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.append(conversation.id, 'user', { text: 'Fixture ' + index }),
      ),
    );
    const record = await store.get(conversation.id, 30, 0);
    assert.equal(record?.messageCount, 11);
    assert.equal(record?.messages[0]?.id, id);
    assert.match(JSON.stringify(record?.messages[0]?.content), /Complete/);
    assert.deepEqual(
      record?.messages.map((message) => message.sequence),
      Array.from({ length: 11 }, (_, index) => index + 1),
    );
    const other = await store.create({
      kind: 'internal_chat',
      title: 'Other fixture',
    });
    await assert.rejects(
      store.upsert(other.id, 'assistant', { text: 'Cannot move evidence' }, id),
      { code: 'CONVERSATION_MESSAGE_CONFLICT' },
    );
    assert.equal((await store.get(other.id, 10, 0))?.messageCount, 0);
  } finally {
    await app.db.close();
  }
});

test('restart closes only unfinished interactive chats and retains completed action evidence', async () => {
  const app = await setup();
  try {
    const store = createConversationStore(app.db);
    const running = await store.create({
      kind: 'internal_chat',
      title: 'Running fixture',
    });
    await store.append(running.id, 'user', { text: 'Create and verify' });
    const id = randomUUID();
    await store.upsert(
      running.id,
      'assistant',
      {
        uiMessage: {
          id,
          role: 'assistant',
          metadata: { status: 'running' },
          parts: [
            {
              type: 'tool-sources_create',
              toolCallId: 'committed',
              state: 'output-available',
              input: {},
              output: '{"id":"saved-fixture"}',
            },
          ],
        },
      },
      id,
    );
    const completed = await store.create({
      kind: 'internal_chat',
      title: 'Completed fixture',
    });
    await store.finish(completed.id, 'completed');
    const repair = await store.create({
      kind: 'auto_repair',
      title: 'Repair fixture',
    });
    await store.interruptChats();
    const record = await store.get(running.id, 20, 0);
    assert.equal(record?.status, 'failed');
    assert.equal(record?.messageCount, 2);
    assert.match(JSON.stringify(record?.messages[1]?.content), /saved-fixture/);
    assert.match(
      JSON.stringify(record?.messages[1]?.content),
      /"status":"failed"/,
    );
    assert.equal((await store.get(completed.id, 1, 0))?.status, 'completed');
    assert.equal((await store.get(repair.id, 1, 0))?.status, 'running');
    await store.interruptChats();
    assert.equal((await store.get(running.id, 20, 0))?.messageCount, 2);
  } finally {
    await app.db.close();
  }
});

test('repair summaries distinguish empty interrupted admission from recorded execution',async t=>{
  const app=await setup();t.after(()=>app.db.close());
  const store=createConversationStore(app.db);
  const empty=await store.create({kind:'auto_repair',title:'No execution evidence'});
  await store.append(empty.id,'assistant',{text:'SERVICE_RESTARTED'});await store.finish(empty.id,'failed');
  const started=await store.create({kind:'auto_repair',title:'Started investigation'});
  await store.append(started.id,'user',{text:'Investigate this failure'});await store.finish(started.id,'failed');
  const rows=await store.list({limit:10,offset:0});
  assert.equal(rows.find(x=>x.id===empty.id)?.executionStarted,false);
  assert.equal(rows.find(x=>x.id===started.id)?.executionStarted,true);
  assert.equal((await store.get(empty.id,10,0))?.status,'failed');
  assert.deepEqual((await store.list({repairOutcome:'not_started',limit:10,offset:0})).map(row => row.id), [empty.id]);
});

test('repair outcome filtering uses persisted results before pagination', async t => {
  const app = await setup();
  t.after(() => app.db.close());
  const conversations = createConversationStore(app.db);
  const repairs = createRepairStore(app.db);
  const source = await app.engine.saveSource({
    name: 'Repair filtering fixture', type: 'custom', url: 'https://example.com/feed', code: 'export default async () => []',
  });
  const ids = new Map<string, string>();
  for (const outcome of ['needs_user', 'succeeded', 'verification_failed', 'maintenance', 'model_unavailable'] as const) {
    const status = outcome === 'verification_failed' || outcome === 'model_unavailable' ? 'failed' : outcome;
    const chat = await conversations.create({kind: 'auto_repair', title: outcome, sourceId: source.id});
    await repairs.finish({
      id: randomUUID(), sourceId: source.id, conversationId: chat.id,
      status, failureCode: null, failureMessage: null, model: null, committed: outcome === 'verification_failed',
      diagnosis: outcome === 'model_unavailable' ? '修复失败：LLM_NOT_CONFIGURED: 请先配置 AI 模型' : null,
    });
    await conversations.finish(chat.id, status === 'failed' ? 'failed' : 'completed');
    ids.set(outcome, chat.id);
  }
  for (const [outcome, id] of ids) {
    const rows = await conversations.list({ kind: 'auto_repair', repairOutcome: outcome, limit: 1, offset: 0 });
    assert.deepEqual(rows.map(row => row.id), [id]);
    assert.equal(rows[0]?.repairOutcome, outcome);
    assert.equal((await conversations.get(id, 10, 0))?.repairOutcome, outcome);
  }
});

for (const kind of ['internal_chat', 'auto_repair'] as const)
  test(`deleting ${kind} removes all transcript pages and compaction without losing independent results`, async t => {
    const app = await setup();
    t.after(() => app.db.close());
    const store = createConversationStore(app.db);
    const source = await app.engine.saveSource({name:'Deletion fixture',type:'custom',url:'https://example.com/',code:'export default async function(){return []}'});
    const target = await store.create({kind,sourceId:source.id,title:'Disposable transcript'});
    const other = await store.create({kind:'internal_chat',title:'Keep this conversation'});
    await store.append(other.id,'user',{text:'Keep this message'});
    // More than one UI page, including hidden tool outputs and the repair prompt.
    for (let i=0;i<205;i++) await store.append(target.id,i%2?'tool':'assistant',{
      text:'Disposable content '+i,repairPrompt:{system:'Disposable system prompt',user:'Disposable task'},
    });
    await store.setCompaction(target.id,{summary:'Disposable summary',coveredSequence:100,model:'fixture',updatedAt:new Date().toISOString()});
    await store.finish(target.id,'completed');
    const repairId=randomUUID();
    await app.db.query("INSERT INTO source_repairs(id,source_id,status,conversation_id,diagnosis) VALUES($1,$2,'succeeded',$3,'Independent repair outcome')",[repairId,source.id,target.id]);
    const usage = createAiUsageService(app.db);
    const operationId=randomUUID();
    const call=await usage.start({module:'chat',phase:'reply',operationId,conversationId:target.id},{model:'fixture',protocol:'chat-completions',attempt:1,logicalCallId:randomUUID(),diagnostics:{}});
    await call.finish({status:'succeeded',tokens:usageTokens({prompt_tokens:10,completion_tokens:2},'chat-completions')});
    assert.equal(await store.delete(target.id),true);
    assert.equal(await store.get(target.id,200,0),undefined);
    assert.equal((await app.db.query('SELECT count(*)::int AS n FROM agent_messages WHERE conversation_id=$1',[target.id])).rows[0]?.n,0);
    assert.equal((await store.list({limit:100,offset:0})).some(x=>x.id===target.id),false);
    assert.equal((await store.get(other.id,10,0))?.messageCount,1);
    assert.ok(await app.store.getSource(source.id));
    const repair=(await app.db.query('SELECT conversation_id,diagnosis FROM source_repairs WHERE id=$1',[repairId])).rows[0];
    assert.equal(repair?.conversation_id,null);
    assert.equal(repair?.diagnosis,'Independent repair outcome');
    const ledger=(await app.db.query('SELECT context,input_tokens,output_tokens FROM ai_model_calls WHERE operation_id=$1',[operationId])).rows[0];
    assert.ok(ledger);
    assert.equal((ledger.context as Record<string,unknown>).conversationId,undefined);
    assert.equal(Number(ledger.input_tokens),10);
    assert.equal(Number(ledger.output_tokens),2);
    await assert.rejects(store.append(target.id,'assistant',{text:'Late content cannot recreate the deleted conversation'}),{code:'CONVERSATION_NOT_FOUND'});
    await assert.rejects(store.finish(target.id, 'running'), { code: 'CONVERSATION_NOT_FOUND' });
    assert.equal(await store.delete(target.id),false);
  });

test('running conversations reject deletion atomically until stopped',async t=>{
  const app=await setup();t.after(()=>app.db.close());
  const store=createConversationStore(app.db);
  for(const kind of ['internal_chat','auto_repair'] as const){
    const c=await store.create({kind,title:'Active work'});
    await store.append(c.id,'user',{text:'Retain evidence until finished'});
    await assert.rejects(store.delete(c.id),{code:'CONVERSATION_BUSY'});
    assert.equal((await store.get(c.id,10,0))?.messageCount,1);
    await store.finish(c.id,'aborted');
    assert.equal(await store.delete(c.id),true);
  }
});
