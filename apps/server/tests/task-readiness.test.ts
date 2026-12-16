import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setup } from './helpers.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

test('fast checks surface ready event scopes beyond idle tasks without acknowledging unmatched events', async (t) => {
  const app = await setup();
  const store = createTaskStore(app.db);
  const tables = createTableService(app.db);
  const tools = createPlatformTools({ tables } as PlatformServices);
  const llm = {
    chat: async () => {
      throw Error('Unexpected model');
    },
  };
  const tasks = createTaskService({
    store,
    execute: fixtureExecute,
    settings: createLlmSettings(app.settingsStore, llm),
    tools: () => tools,
    llm,
  });
  t.after(async () => {
    await tasks.close();
    await app.db.close();
  });
  const source = await app.engine.saveSource({
    type: 'custom',
    name: 'fixture',
    url: 'https://fixture.example/',
    enabled: false,
    code: 'export default async()=>[];',
  });
  await tables.save({
    id: 'table_input',
    title: 'Fixture',
    schema: { type: 'object' },
  });
  const task = {
    name: 'Test',
    enabled: true,
    nodes: [
      { id: 'process', name: 'Test', code: 'export default async()=>null;' },
    ],
  };
  for (let i = 0; i < 22; i++)
    await tasks.save({ ...task, onCollection: { sourceIds: [randomUUID()] } });
  const matching = await tasks.save({
    ...task,
    onCollection: { sourceIds: [source.id], contentKinds: ['document'] },
  });
  const otherKind = await tasks.save({
    ...task,
    onCollection: { sourceIds: [], contentKinds: ['record'] },
  });
  const onTable = await tasks.save({
    ...task,
    onTable: { tableId: 'table_input', operations: ['put'] },
  });
  const deleted = await tasks.save({
    ...task,
    onTable: { tableId: 'table_input', operations: ['delete'] },
  });
  assert.deepEqual(await store.due(true), []);
  const r = await app.store.startRun(source);
  await app.store.complete(
    r.id,
    source.id,
    [{ externalId: 'test', content: 'first' }],
    [],
  );
  await tables.putRow('table_input', 'one', { value: 1 });
  const before = await store.get(matching.taskId);
  const expected = new Set([onTable.taskId, matching.taskId]);
  for (let n = 0; n < 2; n++)
    assert.deepEqual(
      new Set((await store.due(true)).map((t) => t.id)),
      expected,
    );
  assert.equal(
    (await store.get(matching.taskId))?.collectionCursor,
    before?.collectionCursor,
  );
  await tasks.tick(true);
  assert.equal((await store.runs(matching.taskId)).length, 1);
  assert.equal((await store.runs(onTable.taskId)).length, 1);
  assert.deepEqual(await store.runs(otherKind.taskId), []);
  assert.deepEqual(await store.runs(deleted.taskId), []);
  assert.deepEqual(await store.due(true), []);
  assert.equal((await store.due()).length, 20);
});

test('a ready subscriber behind a busy slot is admitted on release without waiting for the next timer', async (t) => {
  const app = await setup();
  const store = createTaskStore(app.db);
  const tables = createTableService(app.db);
  const tools = createPlatformTools({ tables } as PlatformServices);
  const llm = {
    chat: async () => {
      throw Error('unexpected model');
    },
  };
  const release = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  let calls = 0;
  const tasks = createTaskService({
    maxConcurrentRuns: 1,
    store,
    tools: () => tools,
    llm,
    settings: createLlmSettings(app.settingsStore, llm),
    async execute() {
      if (++calls === 1) await release.promise;
      else resumed.resolve();
      return null;
    },
  });
  t.after(async () => {
    release.resolve();
    await tasks.close();
    await app.db.close();
  });
  await tables.save({
    id: 'ready_events',
    title: 'Input',
    schema: { type: 'object' },
  });
  const subscribers = [];
  for (let n = 0; n < 2; n++)
    subscribers.push(
      await tasks.save({
        name: 'Subscriber ' + n,
        enabled: true,
        onTable: { tableId: 'ready_events', operations: ['put'] },
        nodes: [
          { id: 'read', name: 'Read', code: 'export default async()=>null;' },
        ],
      }),
    );
  await tables.putRow('ready_events', 'one', { value: 1 });
  await tasks.tick(true);
  assert.equal((await store.due(true)).length, 1);
  release.resolve();
  await Promise.race([
    resumed.promise,
    new Promise<void>((resolve) =>
      AbortSignal.timeout(1500).addEventListener('abort', () => resolve(), {
        once: true,
      }),
    ),
  ]);
  assert.equal(calls, 2);
  for (const subscriber of subscribers)
    assert.equal((await store.runs(subscriber.taskId)).length, 1);
});

test('inactive grants do not starve unrelated work beyond the scheduler page or advance subscriptions', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const store = createTaskStore(db);
  const unavailable = ['items_get'];
  await db.query(
    `INSERT INTO processing_tasks(id,definition,next_run_at)
  SELECT gen_random_uuid(),$1::jsonb,now()-interval '1 hour' FROM generate_series(1,25)`,
    [
      JSON.stringify({
        name: 'Waiting',
        enabled: true,
        nodes: [{ tools: unavailable }],
      }),
    ],
  );
  const id = randomUUID();
  await db.query(
    "INSERT INTO processing_tasks(id,definition,next_run_at) VALUES($1,$2::jsonb,now()-interval '1 minute')",
    [
      id,
      JSON.stringify({ name: 'Ready', enabled: true, nodes: [{ tools: [] }] }),
    ],
  );
  assert.equal((await store.due(true)).length, 20);
  assert.deepEqual(
    (await store.due(true, false, unavailable)).map((task) => task.id),
    [id],
  );
  assert.deepEqual(
    (await store.due(false, false, unavailable)).map((task) => task.id),
    [id],
  );
  assert.equal((await store.due(true)).length, 20);
  const op='topics__count_items';
  await db.query(`UPDATE processing_tasks SET definition=jsonb_set(definition,'{nodes}',$2::jsonb) WHERE id<>$1`,
    [id,JSON.stringify([{tools:[op]}])]);
  for(const ready of [true,false]){
    for(const blocked of [[],unavailable]){
      assert.deepEqual((await store.due(ready,true,blocked,true,{models:true,dynamic:[]})).map(row=>row.id),[id]);
      assert.equal((await store.due(ready,true,blocked,true,{models:true,dynamic:[op]})).length,20);
    }
  }
  await db.query(`UPDATE processing_tasks SET definition=jsonb_set(definition,'{nodes}',$2::jsonb) WHERE id<>$1`,
    [id,JSON.stringify([{modelCall:{prompt:'fixture'},tools:[]}])]);
  assert.deepEqual((await store.due(true,true,[],true,{models:false,dynamic:[]})).map(row=>row.id),[id]);
  // Connection grants must also be excluded before the page limit, while
  // ordinary HTTP tasks remain schedulable with no external accounts app.
  await db.query(`UPDATE processing_tasks SET definition=jsonb_set(definition,'{nodes}',$2::jsonb)
    WHERE id<>$1`,[id,JSON.stringify([{tools:['http_request'],httpAuthConnectionIds:[randomUUID()]}])]);
  for (const ready of [false,true])
    assert.deepEqual((await store.due(ready,true,[],false)).map(task=>task.id),[id]);
  assert.equal((await store.due(true)).length,20);
});

test('failure observers receive only scoped committed failures once, survive restart and ignore disabled periods',async t=>{
 const app=await setup();
 const store=createTaskStore(app.db);
 const llm={chat:async()=>{throw Error('Model not expected')}};
 const create=()=>createTaskService({
   store,execute:fixtureExecute,settings:createLlmSettings(app.settingsStore,llm),
   tools:()=>createPlatformTools({} as PlatformServices),llm,
 });
 let tasks=create();
 t.after(async()=>{await tasks.close();await app.db.close();});
 const source=async(name:string)=>app.engine.saveSource({name,url:'https://fixture.example/'+name,type:'custom',code:'export default async()=>[];'});
 const a=await source('a'),b=await source('b');
 const fail=async (source:typeof a)=>{
   const run=await app.store.startRun(source);
   await app.store.fail(run.id,source.id,'HTTP_FAILED: private fixture body');
   return run.id;
 };
 await fail(a);
 const input={name:'Observe',enabled:true,onSourceFailure:{sourceIds:[a.id]},nodes:[{id:'record',name:'Record',code:"import type {TaskContext} from '@omniweaver/task';export default (ctx:TaskContext)=>ctx.input;"}]};
 const first=await tasks.save(input);
 assert.equal((await tasks.validate({...input,onTable:{tableId:'x'}})).valid,false);
 await fail(b);
 assert.deepEqual(await store.due(true),[]);
 const event=await fail(a);
 assert.equal((await store.due(true))[0].id,first.taskId);
 assert.deepEqual(await store.due(true,false),[]);
 await tasks.close();
 tasks=create();
 await tasks.recover();
 await tasks.tick(true);
 const settled=async()=>{
   for(let i=0;i<200;i++){
     const runs=await store.runs(first.taskId);
     if(runs[0] && runs[0].status!=='running')return runs;
     await new Promise(resolve=>setTimeout(resolve,10));
   }
   throw Error('Observer did not settle');
 };
 const runs=await settled();
 assert.equal(runs[0].status,'succeeded');
 assert.equal(runs[0].trigger,'source_failure');
 const run=await store.getRun(runs[0].id);
 assert.deepEqual(run!.steps[0].output,{sourceId:a.id,sourceRunId:event,failureCode:'HTTP_FAILED'});
 await tasks.tick();
 assert.equal((await store.runs(first.taskId)).length,1);
 const paused=await tasks.save({...input,enabled:false},first.taskId,first.revision);
 await fail(a);
 const resumed=await tasks.save(input,first.taskId,paused.revision);
 assert.deepEqual(await store.due(true),[]);
 const pending=await fail(a);
 await tasks.save({...input,name:'Updated description'},first.taskId,resumed.revision);
 await tasks.tick(true);
 const next=await settled();
 assert.equal(next.length,2);
 assert.equal((await store.getRun(next[0].id))!.requestId,pending);
});
