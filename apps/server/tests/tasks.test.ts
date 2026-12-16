import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTableService } from '../src/tables/service.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createSourceService } from '../src/source/service.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import type { LlmClient } from '../src/ai/llm/client.ts';
import {
  createPlatformTools,
  type PlatformServices,
  type OmniToolRegistry,
} from '../src/ai/tools/index.ts';
import { createOmniMcpServer } from '../src/ai/mcp/server.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
const code = (body: string) =>
  `import type { TaskContext, Json } from '@omniweaver/task'; export default async function(ctx: TaskContext): Promise<Json> { ${body} }`;
const node = (
  id: string,
  body = 'return ctx.input;',
  dependsOn: string[] = [],
) => ({ id, name: id, dependsOn, code: code(body) });
for (const family of ["collection", "table"] as const) {
  for (const change of [
    "create",
    "activate",
    "metadata",
    "after-run",
  ] as const) {
    test(`event ${family} ${change} stays ready beyond twenty empty subscribers`, async () => {
      const h = await harness();
      try {
        let idle: string, ready: string, emit: (key: string) => Promise<void>;
        if (family === "collection") {
          const a = await h.engine.saveSource({
            name: "Idle",
            type: "custom",
            url: "https://idle.example",
            enabled: false,
            code: "export default async()=>[];",
          });
          const b = await h.engine.saveSource({
            name: "Ready",
            type: "custom",
            url: "https://ready.example",
            enabled: false,
            code: "export default async()=>[];",
          });
          idle = a.id;
          ready = b.id;
          const collection = createCollectionStore(h.db);
          emit = async (key) => {
            const r = await collection.startRun(b);
            await collection.complete(
              r.id,
              b.id,
              [{ externalId: key, content: "Input " + key }],
              [],
            );
          };
        } else {
          for (const id of ["idle_events", "ready_events"])
            await h.tables.save({
              id,
              title: id,
              schema: {
                type: "object",
                properties: { amount: { type: "integer" } },
                required: ["amount"],
              },
            });
          idle = "idle_events";
          ready = "ready_events";
          emit = async (key) => {
            await h.tables.putRow(ready, key, { amount: 1 });
          };
        }
        const scope = (id: string) =>
          family === "collection"
            ? { onCollection: { sourceIds: [id] } }
            : { onTable: { tableId: id } };
        const read = node(
          "read",
          "return {seen:ctx.event?.changes.length??ctx.tableEvent?.changes.length??0};",
        );
        for (let index = 0; index < 20; index++)
          await h.service.save({
            name: "Empty " + index,
            enabled: true,
            ...scope(idle),
            nodes: [read],
          });
        await h.service.tick();
        const definition = {
          name: "Ready " + change,
          enabled: change !== "activate",
          ...scope(ready),
          nodes: [read],
        };
        let saved = await h.service.save(definition);
        const before = (await h.service.get(saved.taskId)).task;
        if (change === "activate" || change === "metadata")
          saved = await h.service.save(
            { ...definition, enabled: true, description: "Metadata only" },
            saved.taskId,
            saved.revision,
          );
        const after = (await h.service.get(saved.taskId)).task;
        assert.equal(after.collectionCursor, before.collectionCursor);
        assert.equal(after.tableCursor, before.tableCursor);
        await emit("first");
        await h.service.tick();
        const first = (await h.service.get(saved.taskId)).runs;
        assert.equal(
          first.length,
          1,
          "ready event must not inherit a periodic delay",
        );
        assert.equal((await h.settle(first[0].id)).run.status, "succeeded");
        if (change === "after-run") {
          await emit("second");
          await h.service.tick();
          const next = (await h.service.get(saved.taskId)).runs;
          assert.equal(
            next.length,
            2,
            "a completed event run must not postpone the next event",
          );
          assert.equal((await h.settle(next[0].id)).run.status, "succeeded");
        }
      } finally {
        await h.close();
      }
    });
  }
}

for (const family of ["collection", "table"] as const) {
  test(`event ${family} restart clears legacy interval checks without moving ownership`, async () => {
    const h = await harness();
    let restarted: ReturnType<typeof createTaskService> | undefined;
    try {
      let idle: string, ready: string, emit: (key: string) => Promise<void>;
      if (family === "collection") {
        const a = await h.engine.saveSource({
          name: "Idle",
          type: "custom",
          url: "https://idle.example",
          enabled: false,
          code: "export default async()=>[];",
        });
        const b = await h.engine.saveSource({
          name: "Ready",
          type: "custom",
          url: "https://ready.example",
          enabled: false,
          code: "export default async()=>[];",
        });
        idle = a.id;
        ready = b.id;
        const collection = createCollectionStore(h.db);
        emit = async (key) => {
          const r = await collection.startRun(b);
          await collection.complete(
            r.id,
            b.id,
            [{ externalId: key, content: "Input " + key }],
            [],
          );
        };
      } else {
        for (const id of ["idle_restart", "ready_restart"])
          await h.tables.save({
            id,
            title: id,
            schema: {
              type: "object",
              properties: { amount: { type: "integer" } },
              required: ["amount"],
            },
          });
        idle = "idle_restart";
        ready = "ready_restart";
        emit = async (key) => {
          await h.tables.putRow(ready, key, { amount: 1 });
        };
      }
      const scope = (id: string, priority = false) =>
        family === "collection"
          ? {
              onCollection: {
                sourceIds: [id],
                ...(priority ? { prioritySourceIds: [id], batchSize: 1 } : {}),
              },
            }
          : {
              onTable: {
                tableId: id,
                ...(priority
                  ? { recentWindowSeconds: 3600, batchSize: 1 }
                  : {}),
              },
            };
      for (let index = 0; index < 20; index++)
        await h.service.save({
          name: "Empty " + index,
          enabled: true,
          ...scope(idle),
          nodes: [node("read", "return null;")],
        });
      await h.service.tick();
      const saved = await h.service.save({
        name: "Restart ready",
        enabled: true,
        ...scope(ready, true),
        nodes: [
          node(
            "read",
            "return ctx.fail('TASK_FIXTURE_RETRY','Fixture retry');",
          ),
        ],
      });
      await emit("one");
      await emit("two");
      await h.service.tick();
      const failed = (
        await h.settle((await h.service.get(saved.taskId)).runs[0].id)
      ).run;
      assert.equal(failed.status, "failed");
      assert.ok(failed.retryAt);
      const receipt =
        family === "collection"
          ? "collection_priority_receipts"
          : "table_priority_receipts";
      const receipts = () =>
        h.db.query(
          "SELECT sequence::text AS sequence FROM " +
            receipt +
            " WHERE task_id=$1 ORDER BY sequence",
          [saved.taskId],
        );
      const priorReceipts = (await receipts()).rows;
      assert.ok(priorReceipts.length > 0);
      const before = (await h.service.get(saved.taskId)).task;
      // Exact persisted state written by former event save/admission semantics.
      await h.db.query(
        "UPDATE processing_tasks SET next_run_at=clock_timestamp()+interval '1 day' WHERE id=$1",
        [saved.taskId],
      );
      const interval = await h.service.save({
        name: "Unrelated interval",
        enabled: false,
        intervalSeconds: 600,
        nodes: [node("read")],
      });
      const intervalReady = await h.service.save(
        { ...interval.task.definition, enabled: true },
        interval.taskId,
        interval.revision,
      );
      const calendar = await h.service.save({
        name: "Unrelated calendar",
        enabled: true,
        onSchedule: { frequency: "daily", time: "23:59", timeZone: "UTC" },
        nodes: [node("read")],
      });
      const intervalAt = intervalReady.task.nextRunAt,
        calendarAt = calendar.task.nextRunAt;
      await h.service.close();
      const llm = {
        chat: async () => ({ content: "fixture", model: "fixture" }),
      };
      restarted = createTaskService({
        store: createTaskStore(h.db),
        execute: fixtureExecute,
        llm,
        settings: h.settings,
        tools: () => h.tools,
      });
      await restarted.recover();
      const recovered = (await restarted.get(saved.taskId)).task;
      assert.equal(recovered.collectionCursor, before.collectionCursor);
      assert.equal(recovered.tableCursor, before.tableCursor);
      assert.deepEqual((await receipts()).rows, priorReceipts);
      assert.equal(
        (await restarted.getRun(failed.id)).run.retryAt,
        failed.retryAt,
      );
      assert.equal(
        (await restarted.get(interval.taskId)).task.nextRunAt,
        intervalAt,
      );
      assert.equal(
        (await restarted.get(calendar.taskId)).task.nextRunAt,
        calendarAt,
      );
      for (let index = 0; index < 2; index++) await restarted.tick();
      assert.equal(
        (await restarted.get(saved.taskId)).runs.length,
        2,
        "retained next input must be admitted after bounded empty scans",
      );
    } finally {
      await restarted?.close();
      await h.close();
    }
  });
}

async function harness(
  chat: LlmClient['chat'] = async () => ({
    content: '总结完成',
    model: 'fixture',
  }),
  services: Partial<PlatformServices> = {},
  canSchedule?: Parameters<typeof createTaskService>[0]['canSchedule'],
  maxConcurrentRuns?: number,
) {
  const app = await setup();
  const store = createTaskStore(app.db);
  const llm: LlmClient = { chat };
  const settings = createLlmSettings(app.settingsStore, llm);
  await settings.update({
    enabled: true,
    endpoint: 'https://model.example/v1',
    model: 'fixture',
  });
  let tools: OmniToolRegistry;
  const mcpCalls: unknown[][] = [];
  const cleanupCalls: string[] = [];
  const browserOwners: string[] = [];
  const service = createTaskService({
    store,
    applicationTools:()=>services.applications?.operations().workflow??[],
    // These event-lifecycle fixtures explicitly prune on each tick.
    // Production separates maintenance scans from run admission.
    pruneIntervalMs: 0,
    canSchedule,
    maxConcurrentRuns,
    cleanup: async (clientId) => {
      cleanupCalls.push(clientId);
    },
    execute: fixtureExecute,
    llm,
    settings,
    tools: () => tools,
    mcpCall: async (...args) => {
      mcpCalls.push(args);
      return { remote: true };
    },
  });
  const tables = createTableService(app.db);
  tools = createPlatformTools({
    ...services,
    tasks: service,
    tables,
    browser: {
      available: true,
      open: async (input: { url?: string }, clientId: string) => {
        browserOwners.push(clientId);
        return {
          sessionId: randomUUID(),
          expiresAt: new Date().toISOString(),
          url: input.url ?? 'about:blank',
          title: 'fixture',
        };
      },
    },
  } as PlatformServices);
  const settle = async (id: string) => {
    for (let i = 0; i < 2000; i++) {
      const v = await service.getRun(id);
      if (v.run.status !== 'running') return v;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('Run did not finish');
  };
  const start = (
    taskId: string,
    revision = 1,
    input?: import('@omniweaver/runtime').JsonValue,
  ) =>
    service.start(taskId, {
      revision,
      requestId: randomUUID(),
      ...(input === undefined ? {} : { input }),
    });
  const close = async () => {
    await service.close();
    await app.db.close();
  };
  return {
    ...app,
    store,
    service,
    tables,
    tools,
    settings,
    settle,
    start,
    close,
    mcpCalls,
    cleanupCalls,
    browserOwners,
  };
}

test('default scheduler maintenance waits for its cadence instead of scanning every tick',async t=>{
  const h=await harness();t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,4)});let scans=0;
  h.store.pruneChanges=async()=>{scans++;};
  const service=createTaskService({store:h.store,llm:{chat:async()=>({model:'fixture',content:'Unused'})},settings:h.settings,tools:()=>h.tools});
  try{
    await service.tick();await service.tick();assert.equal(scans,0);
    t.mock.timers.tick(29999);await service.tick();assert.equal(scans,0);
    t.mock.timers.tick(1);await service.tick();assert.equal(scans,1);
    await service.tick();assert.equal(scans,1);
  }finally{await service.close();await h.close();}
});

for (const stage of ['due', 'configuration'] as const)
  test(`task close drains the ${stage} scheduler preparation without later writes`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const app = await harness(undefined, {}, async () => {
      if (stage === 'configuration') {
        entered.resolve();
        await release.promise;
      }
      return false;
    });
    const due = app.store.due;
    if (stage === 'due')
      app.store.due = async () => {
        entered.resolve();
        await release.promise;
        return due();
      };
    let deferred = 0;
    const defer = app.store.defer;
    app.store.defer = async (...args) => {
      deferred++;
      return defer(...args);
    };
    let tick: Promise<void> | undefined;
    let close: Promise<void> | undefined;
    try {
      await app.service.save({
        name: 'Scheduler fixture',
        enabled: true,
        onCollection: { sourceIds: [], contentKinds: ['document'] },
        nodes: [node('step', 'return null;')],
      });
      tick = app.service.tick();
      await entered.promise;
      let closed = false;
      close = app.service.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        closed,
        false,
        'close returned while an owned scheduler read was pending',
      );
      release.resolve();
      await tick;
      await close;
      assert.equal(
        deferred,
        0,
        'shutdown must not reschedule a task after its configuration read',
      );
    } finally {
      release.resolve();
      await tick;
      await close;
      await app.close();
    }
  });

test('shutdown during run insertion records an interruption without starting a node', async () => {
  const app = await harness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const insert = app.store.insertRun;
  app.store.insertRun = async (...args) => {
    const value = await insert(...args);
    entered.resolve();
    await release.promise;
    return value;
  };
  let pending: ReturnType<typeof app.start> | undefined;
  let closing: Promise<void> | undefined;
  try {
    const saved = await app.service.save({
      name: 'Insertion fixture',
      nodes: [node('step', 'return 1;')],
    });
    pending = app.start(saved.taskId);
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw Error('Fixture admission did not pause');
      }),
    ]);
    closing = app.service.close();
    release.resolve();
    const started = await pending;
    await closing;
    const { run } = await app.service.getRun(started.runId);
    assert.equal(run.status, 'interrupted');
    assert.equal(
      run.steps[0]!.startedAt,
      null,
      'a committed admission after shutdown must not begin a node',
    );
  } finally {
    release.resolve();
    await pending;
    await closing;
    await app.close();
  }
});

test('UUID case cannot bypass an active task deletion or cancellation', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const app = await harness(async () => {
    entered.resolve();
    await release.promise;
    return { model: 'fixture', content: 'Done' };
  });
  const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  try {
    const checked = await app.service.validate({
      name: 'UUID identity fixture',
      nodes: [node('step', "return ctx.ai.run('Wait for the owner');")],
    });
    assert.equal(checked.valid, true);
    if (!checked.valid) throw Error('Invalid fixture');
    await app.store.save(taskId, checked.definition);
    const requestId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const active = await app.service.start(taskId.toUpperCase(), {
      revision: 1,
      requestId: requestId.toUpperCase(),
    });
    await entered.promise;
    assert.equal(active.taskId, taskId);
    assert.deepEqual(
      await app.service.start(taskId, { revision: 1, requestId }),
      active,
    );
    await assert.rejects(app.service.delete(taskId.toUpperCase(), 1), {
      code: 'TASK_BUSY',
    });
    const cancelled = await app.service.cancel(active.runId.toUpperCase());
    assert.equal(cancelled.cancellationRequested, true);
    release.resolve();
    await app.settle(active.runId);
    assert.ok(await app.store.get(taskId));
  } finally {
    release.resolve();
    await app.close();
  }
});

test('task validation rejects ambiguous graphs, undeclared writes and invalid code before save', async () => {
  const h = await harness();
  try {
    for (const nodes of [
      [node('a'), node('a')],
      [node('a', 'return null;', ['missing'])],
      [node('a', 'return null;', ['b']), node('b', 'return null;', ['a'])],
    ])
      await assert.rejects(h.service.save({ name: 'bad', nodes }), {
        code: 'TASK_GRAPH_INVALID',
      });
    await assert.rejects(
      h.service.save({
        name: 'bad',
        nodes: [{ ...node('a'), tools: ['sources_delete'] }],
      }),
      { code: 'TASK_TOOL_DENIED' },
    );
    await assert.rejects(
      h.service.save({
        name: 'bad',
        nodes: [node('a', 'return ctx.unknown();')],
      }),
      { code: 'TASK_CODE_INVALID' },
    );
    assert.equal((await h.service.list()).length, 0);
  } finally {
    await h.close();
  }
});

test('a step drains started data writes before publishing completion to its dependent step', async () => {
  const h = await harness();
  const originalPut = h.store.data.put;
  const originalGet = h.store.data.get;
  let entered!: () => void, release!: () => void, read!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readStarted = new Promise<void>((resolve) => {
    read = resolve;
  });
  try {
    h.store.data.put = async (...args) => {
      entered();
      await gate;
      return originalPut(...args);
    };
    h.store.data.get = async (...args) => {
      if (args[2] === 'wait') await writeStarted;
      else if (args[2] === 'published') read();
      return originalGet(...args);
    };
    const saved = await h.service.save({
      name: 'Owned asynchronous writes',
      nodes: [
        node(
          'write',
          "void ctx.data.put('cache','published',{title:'article',value:{text:'complete'}}); await ctx.data.get('cache','wait'); return true;",
        ),
        node('read', "return ctx.data.get('cache','published');", ['write']),
      ],
    });
    const started = await h.start(saved.taskId);
    await writeStarted;
    // An existing write is held across the guest return. Give an incorrectly
    // admitted dependent read a chance to expose the missing durable value.
    await Promise.race([
      readStarted,
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    release();
    const result = await h.settle(started.runId);
    assert.equal(result.run.status, 'succeeded');
    const output = result.run.steps.find((step) => step.nodeId === 'read')!
      .output as { value?: { text?: string } } | null;
    assert.equal(output?.value?.text, 'complete');
    assert.ok(
      result.run.steps.every((step) =>
        step.events.every((event) => event.status !== 'running'),
      ),
    );
  } finally {
    release();
    h.store.data.put = originalPut;
    h.store.data.get = originalGet;
    await h.close();
  }
});

for (const mode of ['failure', 'cancel'] as const)
  test(`started task writes remain owned until settlement after guest ${mode}`, async () => {
    const h = await harness();
    const originalPut = h.store.data.put;
    const originalGet = h.store.data.get;
    const originalProgress = h.store.progress;
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writeSettled = false,
      prematureCompletion = false;
    try {
      h.store.data.put = async (...args) => {
        entered();
        await gate;
        const value = await originalPut(...args);
        writeSettled = true;
        return value;
      };
      h.store.data.get = async (...args) => {
        await ready;
        return originalGet(...args);
      };
      h.store.progress = async (run) => {
        if (run.status !== 'running' && !writeSettled)
          prematureCompletion = true;
        await originalProgress(run);
      };
      const task = await h.service.save({
        name: 'Interrupted owned write',
        nodes: [
          node(
            'write',
            `void ctx.data.put('cache','published',{title:'article',value:1}); await ctx.data.get('cache','wait'); ${mode === 'failure' ? "throw new Error('fixture');" : 'return await new Promise<Json>(() => {});'}`,
          ),
        ],
      });
      const started = await h.start(task.taskId);
      await ready;
      if (mode === 'cancel') await h.service.cancel(started.runId);
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      const result = await h.settle(started.runId);
      assert.equal(
        result.run.status,
        mode === 'cancel' ? 'cancelled' : 'failed',
      );
      assert.equal(writeSettled, true);
      assert.equal(prematureCompletion, false);
      assert.equal(
        (await originalGet(task.taskId, 'cache', 'published'))?.value,
        1,
      );
      assert.ok(
        result.run.steps[0].events.every((event) => event.status !== 'running'),
      );
    } finally {
      release();
      h.store.data.put = originalPut;
      h.store.data.get = originalGet;
      h.store.progress = originalProgress;
      await h.close();
    }
  });

test('executor uses the displayed graph edges, snapshots revisions, and deduplicates run submissions and result keys', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Graph',
      input: { b: 2, a: 1 },
      nodes: [
        node(
          'save',
          "await ctx.results.save('brief','摘要',ctx.steps.merge); return ctx.results.save('brief','最终摘要',ctx.steps.merge);",
          ['merge'],
        ),
        node(
          'merge',
          'return { first: ctx.steps.first, second: ctx.steps.second, keys: Object.keys(ctx.steps) };',
          ['first', 'second'],
        ),
        node('second', 'return 2;'),
        node('first', 'return ctx.input;'),
      ],
    });
    const requestId = randomUUID();
    assert.equal((await h.service.list())[0].lastRun, null);
    const started = await h.service.start(saved.taskId, {
      revision: 1,
      requestId,
      input: { a: 1, b: 2 },
    });
    const value = await h.settle(started.runId);
    assert.equal(value.run.status, 'succeeded');
    assert.deepEqual((await h.service.list())[0].lastRun, {
      id: started.runId,
      status: 'succeeded',
      trigger: 'manual',
      errorCode: null,
      retryAt: null,
      retryAttempt: 0,
      startedAt: value.run.startedAt,
    });
    assert.deepEqual(
      value.run.steps.map((s) => s.nodeId),
      ['second', 'first', 'merge', 'save'],
    );
    const merge = value.run.steps.find((s) => s.nodeId === 'merge')!;
    assert.deepEqual(merge.output, {
      first: { a: 1, b: 2 },
      second: 2,
      keys: ['first', 'second'],
    });
    assert.equal(value.results.length, 1);
    assert.equal(value.results[0].title, '最终摘要');
    const retried = await h.service.start(saved.taskId, {
      revision: 1,
      requestId,
      input: { b: 2, a: 1 },
    });
    assert.equal(retried.runId, started.runId);
    await assert.rejects(
      h.service.start(saved.taskId, {
        revision: 1,
        requestId,
        input: 'different',
      }),
      { code: 'INPUT_CONFLICT' },
    );
    const edited = await h.service.save(
      {
        ...saved.task.definition,
        name: 'Edited',
        nodes: [node('replacement')],
      },
      saved.taskId,
      1,
    );
    assert.equal(edited.revision, 2);
    await assert.rejects(
      h.service.save(edited.task.definition, saved.taskId, 1),
      { code: 'TASK_REVISION_CONFLICT' },
    );
    assert.equal(
      (await h.service.getRun(started.runId)).run.definition.name,
      'Graph',
    );
    await assert.rejects(h.start(saved.taskId), {
      code: 'TASK_REVISION_CONFLICT',
    });
  } finally {
    await h.close();
  }
});

test('failed steps skip successors and retain committed results; reruns create separate evidence', async () => {
  const h = await harness();
  try {
    const task = await h.service.save({
      name: 'fail',
      nodes: [
        node('save', "return ctx.results.save('one','保留', '已提交');"),
        node('fail', "throw new Error('private details');", ['save']),
        node('last', 'return null;', ['fail']),
      ],
    });
    const r = await h.start(task.taskId),
      first = await h.settle(r.runId);
    assert.equal(first.run.status, 'failed');
    assert.deepEqual(
      first.run.steps.map((s) => s.status),
      ['succeeded', 'failed', 'skipped'],
    );
    assert.equal(first.results[0].content, '已提交');
    assert.equal(first.run.errorCode, 'TASK_STEP_FAILED');
    const second = await h.start(task.taskId);
    assert.notEqual(second.runId, r.runId);
    await h.settle(second.runId);
    assert.equal((await h.service.get(task.taskId)).runs.length, 2);
  } finally {
    await h.close();
  }
});

test('single autonomous AI node uses bounded declared tools; undeclared model tools are denied', async () => {
  let count = 0;
  const h = await harness(async (request) => {
    count++;
    if (count === 1) {
      assert.equal(request.tools?.[0].function.name, 'sources_list');
      return {
        content: '',
        model: 'fixture',
        toolCalls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'sources_list', arguments: '{}' },
          },
        ],
      };
    }
    assert.equal(request.messages.at(-1)?.role, 'tool');
    return { content: '汇总完成', model: 'fixture' };
  });
  try {
    // The shared source service owns this read; no writes are available to task code.
    const baseInvoke = h.tools.invoke.bind(h.tools);
    h.tools.invoke = async (name, input, ctx) =>
      name === 'sources_list' ? { items: [] } : baseInvoke(name, input, ctx);
    const task = await h.service.save({
      name: 'AI',
      nodes: [
        {
          ...node('agent', "return ctx.ai.run('总结来源');"),
          tools: ['sources_list'],
        },
      ],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'succeeded');
    assert.equal(result.run.steps[0].output, '汇总完成');
    assert.deepEqual(
      result.run.steps[0].events.map((e) => e.name),
      ['ai.run', 'sources_list'],
    );
    assert.equal(count, 2);
  } finally {
    await h.close();
  }
});

test('task AI uses the configured model request timeout within the node deadline', async () => {
  const h = await harness(async (request) => {
    assert.equal(request.timeoutMs, 37_000);
    assert.equal(request.maxTokens, 8192);
    assert.equal(request.responseFormat, undefined);
    assert.ok(request.signal instanceof AbortSignal);
    return { content: '完成', model: 'fixture' };
  });
  try {
    await h.settings.update({ timeoutSeconds: 37 });
    const task = await h.service.save({
      name: 'timeout',
      nodes: [node('agent', "return ctx.ai.run('work');")],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'succeeded');
    assert.equal(result.run.steps[0].output, '完成');
  } finally {
    await h.close();
  }
});

test('cancellation is independent of chat; edits cannot change an active run snapshot', async () => {
  let entered!: () => void;
  const entry = new Promise<void>((r) => {
    entered = r;
  });
  const h = await harness(async (request) => {
    entered();
    await new Promise((_, reject) => {
      request.signal!.addEventListener(
        'abort',
        () => reject(new Error('aborted')),
        { once: true },
      );
    });
    throw new Error('unreachable');
  });
  try {
    const task = await h.service.save({
      name: 'Long AI',
      nodes: [
        node('agent', "return ctx.ai.run('wait');"),
        node('later', 'return 1;', ['agent']),
      ],
    });
    const r = await h.start(task.taskId);
    await entry;
    await assert.rejects(h.start(task.taskId), { code: 'TASK_BUSY' });
    await assert.rejects(h.service.delete(task.taskId, task.revision), { code: 'TASK_BUSY' });
    await h.service.save(
      { ...task.task.definition, name: 'Updated during run' },
      task.taskId,
      1,
    );
    assert.equal(
      (await h.service.getRun(r.runId)).run.definition.name,
      'Long AI',
    );
    assert.equal((await h.service.cancel(r.runId)).cancellationRequested, true);
    const result = await h.settle(r.runId);
    assert.equal(result.run.status, 'cancelled');
    assert.equal(result.run.steps[1].status, 'skipped');
  } finally {
    await h.close();
  }
});

test('external MCP invocation requires the exact declared connection and tool', async () => {
  const h = await harness();
  const id = randomUUID();
  try {
    for (const allowed of [false, true]) {
      const task = await h.service.save({
        name: 'MCP',
        nodes: [
          {
            ...node(
              'remote',
              `return ctx.mcp.call('${id}', 'lookup', {query:'test'});`,
            ),
            mcp: allowed ? [{ connectionId: id, tools: ['lookup'] }] : [],
          },
        ],
      });
      const result = await h.settle((await h.start(task.taskId)).runId);
      assert.equal(result.run.status, allowed ? 'succeeded' : 'failed');
    }
    assert.equal(h.mcpCalls.length, 1);
    assert.deepEqual(h.mcpCalls[0].slice(0, 3), [
      id,
      'lookup',
      { query: 'test' },
    ]);
  } finally {
    await h.close();
  }
});

test('restart recovery marks active and pending nodes without replaying effects; enabled schedules run once per interval', async () => {
  const h = await harness();
  try {
    const task = await h.service.save({
      name: 'scheduled',
      enabled: true,
      nodes: [node('a', 'return 5;')],
    });
    await h.service.tick();
    const runs = (await h.service.get(task.taskId)).runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].trigger, 'schedule');
    await h.settle(runs[0].id);
    await h.service.tick();
    assert.equal((await h.service.get(task.taskId)).runs.length, 1);
    const recoveredId = randomUUID();
    const previous = (await h.service.getRun(runs[0].id)).run;
    await h.store.insertRun({
      ...previous,
      id: recoveredId,
      requestId: randomUUID(),
      status: 'running',
      steps: [
        { ...previous.steps[0], status: 'running' },
        { ...previous.steps[0], nodeId: 'pending', status: 'pending' },
      ],
    });
    await h.service.recover();
    const recovered = await h.service.getRun(recoveredId);
    assert.equal(recovered.run.status, 'interrupted');
    assert.deepEqual(
      recovered.run.steps.map((s) => s.status),
      ['interrupted', 'skipped'],
    );
  } finally {
    await h.close();
  }
});

test('restart preserves interrupted evidence and continues without replaying claimed collection batches', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Fixture',
      type: 'custom',
      url: 'https://fixture.example',
      code: 'export default async () => [];',
      enabled: false,
    });
    const subscriptions = await Promise.all(
      [1, 2].map((index) =>
        h.service.save({
          name: `Recovery ${index}`,
          enabled: true,
          onCollection: { prioritySourceIds: [source.id], batchSize: 1 },
          nodes: [node('read', 'return ctx.event;')],
        }),
      ),
    );
    const collection = createCollectionStore(h.db);
    const sourceRun = await collection.startRun(source);
    await collection.complete(
      sourceRun.id,
      source.id,
      [{ externalId: 'one', title: 'First' }],
      [],
    );
    const snapshots = [];
    for (const subscription of subscriptions) {
      const task = (await h.service.get(subscription.taskId)).task;
      const event = await h.store.collectionEvent(task);
      assert.ok(event?.priority);
      const snapshot = {
        id: randomUUID(),
        taskId: task.id,
        revision: task.revision,
        definition: task.definition,
        requestId: randomUUID(),
        trigger: 'collection' as const,
        itemFailures: 0,
        collectionEvent: event,
        tableEvent: null,
        input: null,
        status: 'running' as const,
        errorCode: null,
        steps: [
          {
            nodeId: 'read',
            status: 'pending' as const,
            input: null,
            output: null,
            startedAt: null,
            finishedAt: null,
            errorCode: null,
            events: [],
          },
        ],
        startedAt: new Date().toISOString(),
        finishedAt: null,
      };
      await h.store.insertRun(snapshot);
      snapshots.push(snapshot);
    }
    await h.service.recover();
    for (const snapshot of snapshots) {
      assert.equal(
        (await h.service.getRun(snapshot.id)).run.status,
        'interrupted',
      );
      assert.equal(
        (await h.service.get(snapshot.taskId)).collectionBacklog?.count,
        0,
      );
    }
    await h.service.tick();
    for (const snapshot of snapshots) {
      assert.equal((await h.service.get(snapshot.taskId)).runs.length, 1);
    }
  } finally {
    await h.close();
  }
});

test('HTTP and an external MCP client create, edit, run and inspect the same durable task', async () => {
  const h = await harness();
  const token = 'task-tests-owner-token-123456789';
  const server = createApiServer({
    engine: h.engine,
    apiToken: token,
    dependencies: { tasks: h.service } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const mcpServer = createOmniMcpServer(
    { tasks: h.service } as PlatformServices,
    h.tools,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(b);
  const client = new Client({ name: 'external-task-client', version: '1' });
  await client.connect(a);
  const request = (p: string, method = 'GET', v?: unknown) =>
    fetch(origin + p, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(v === undefined ? {} : { body: JSON.stringify(v) }),
    });
  try {
    assert.equal((await fetch(origin + '/api/tasks')).status, 401);
    const created = await client.callTool({
      name: 'tasks_save',
      arguments: {
        definition: {
          name: 'MCP task',
          nodes: [
            node(
              'one',
              `await ctx.data.put('records','one',{title:'fixture',value:{tag:'one'},text:'searchable content'}); return 42;`,
            ),
          ],
        },
      },
    });
    assert.equal(created.isError, undefined);
    const saved = created.structuredContent as {
      taskId: string;
      revision: number;
    };
    const fetched = await (await request(`/api/tasks/${saved.taskId}`)).json();
    assert.ok(fetched.task, JSON.stringify({ saved, fetched }));
    assert.equal(fetched.task.definition.name, 'MCP task');
    const conflict = await request(`/api/tasks/${saved.taskId}`, 'PUT', {
      revision: 99,
      definition: fetched.task.definition,
    });
    assert.equal(conflict.status, 409);
    const ran = await request(`/api/tasks/${saved.taskId}/run`, 'POST', {
      revision: 1,
      requestId: randomUUID(),
    });
    assert.equal(ran.status, 202);
    const run = await ran.json();
    await h.settle(run.runId);
    const dataResponse = await request(
      `/api/tasks/${saved.taskId}/data?query=searchable`,
    );
    assert.equal(dataResponse.status, 200);
    assert.equal((await dataResponse.json()).items[0].runId, run.runId);
    const recentQuery = encodeURIComponent(
      JSON.stringify({ field: 'updatedAt', direction: 'desc' }),
    );
    assert.equal(
      (await request(`/api/tasks/${saved.taskId}/data?orderBy=${recentQuery}`))
        .status,
      200,
    );
    assert.equal(
      (await request(`/api/tasks/${saved.taskId}/data?orderBy=invalid-json`))
        .status,
      400,
    );
    const unsafeOrder = encodeURIComponent(
      JSON.stringify({ field: 'updatedAt; DROP TABLE processing_data' }),
    );
    assert.equal(
      (await request(`/api/tasks/${saved.taskId}/data?orderBy=${unsafeOrder}`))
        .status,
      400,
    );
    const dataTool = await client.callTool({
      name: 'task_data_get',
      arguments: { taskId: saved.taskId, dataset: 'records', key: 'one' },
    });
    assert.equal(
      (dataTool.structuredContent as { record: { title: string } }).record
        .title,
      'fixture',
    );
    const inspected = await client.callTool({
      name: 'task_runs_get',
      arguments: { runId: run.runId },
    });
    assert.equal(
      (inspected.structuredContent as { run: { status: string } }).run.status,
      'succeeded',
    );
    assert.equal(
      (await request(`/api/tasks/${saved.taskId}/run`, 'POST', { revision: 1 }))
        .status,
      400,
    );
  } finally {
    await client.close();
    await mcpServer.close();
    await new Promise<void>((r) => server.close(() => r()));
    await h.close();
  }
});

test('AI tool attempts outside node grants never execute and compiler diagnostics are inspectable', async () => {
  const h = await harness(async () => ({
    content: '',
    model: 'fixture',
    toolCalls: [
      {
        id: 'denied',
        type: 'function',
        function: { name: 'sources_delete', arguments: '{}' },
      },
    ],
  }));
  try {
    const invalid = await h.service.validate({
      name: 'bad',
      nodes: [node('invalid', 'return ctx.nonexistent();')],
    });
    assert.equal(invalid.valid, false);
    if (!invalid.valid) assert.match(invalid.message, /invalid.*TYPE_ERROR/);
    let called = false;
    h.tools.invoke = async () => {
      called = true;
      return {};
    };
    const task = await h.service.save({
      name: 'restricted AI',
      nodes: [node('agent', "return ctx.ai.run('do work');")],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'failed');
    assert.equal(called, false);
  } finally {
    await h.close();
  }
});

test('node deadline aborts model work and preserves an honest failed status without running successors', async () => {
  let aborted = false;
  const h = await harness(async (request) => {
    await new Promise((_, reject) =>
      request.signal!.addEventListener(
        'abort',
        () => {
          aborted = true;
          reject(new Error('aborted'));
        },
        { once: true },
      ),
    );
    throw new Error('unreachable');
  });
  try {
    const task = await h.service.save({
      name: 'deadline',
      nodes: [
        { ...node('agent', "return ctx.ai.run('wait');"), timeoutSeconds: 1 },
        node('later', 'return null;', ['agent']),
      ],
    });
    const value = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(aborted, true);
    assert.equal(value.run.status, 'failed');
    assert.equal(value.run.errorCode, 'TASK_STEP_TIMEOUT');
    assert.deepEqual(
      value.run.steps.map((s) => s.status),
      ['failed', 'skipped'],
    );
  } finally {
    await h.close();
  }
});

test('model credentials echoed upstream never enter node output or saved results', async () => {
  const credential = 'fixture-task-model-private-key';
  const h = await harness(async () => ({
    content: credential,
    model: 'fixture',
  }));
  try {
    await h.settings.update({ apiKey: credential });
    const task = await h.service.save({
      name: 'secret boundary',
      nodes: [
        node(
          'agent',
          "const text = await ctx.ai.run('test'); return ctx.results.save('safe', 'result', text);",
        ),
      ],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'succeeded');
    assert.equal(result.results[0].content, '[redacted]');
    assert.equal(JSON.stringify(result).includes(credential), false);
  } finally {
    await h.close();
  }
});

test('collection tasks consume new versions only, preserve filters, and persist successful batch positions', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Fixture',
      type: 'custom',
      url: 'https://fixture.example',
      code: 'export default async () => [];',
      config: {},
      enabled: false,
      intervalSeconds: 60,
    });
    const collection = createCollectionStore(h.db);
    const write = async (
      title: string,
      kind: 'document' | 'message' = 'document',
    ) => {
      const r = await collection.startRun(source);
      await collection.complete(
        r.id,
        source.id,
        [{ externalId: kind, title, contentKind: kind }],
        ['fixture'],
      );
    };
    await write('Before subscription');
    const saved = await h.service.save({
      name: 'Consumer',
      enabled: true,
      onCollection: { sourceIds: [source.id], batchSize: 1 },
      nodes: [
        node(
          'save',
          `
      const e = ctx.event!;
      for (const change of e.changes) await ctx.data.put('records', change.itemId, {title: change.contentHash, value: change});
      return e;
    `,
        ),
      ],
    });
    await h.service.tick();
    assert.equal(
      (await h.service.get(saved.taskId)).runs.length,
      0,
      'no historical backfill',
    );
    await write('Ignored message', 'message');
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, 0);
    await write('New version');
    await h.service.tick();
    const first = (await h.service.get(saved.taskId)).runs[0];
    const finished = await h.settle(first.id);
    // settle observes final status before the acknowledgement query completes.
    await h.service.close();
    assert.equal(finished.run.trigger, 'collection');
    assert.equal(finished.run.collectionEvent!.changes.length, 1);
    const data = await h.service.dataList({
      taskId: saved.taskId,
      dataset: 'records',
    });
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].runId, first.id);
    const cursor = (await h.service.get(saved.taskId)).task.collectionCursor;
    assert.equal(cursor, finished.run.collectionEvent!.through);
    const clock = (
      await h.db.query('SELECT value FROM collection_change_clock')
    ).rows[0].value;
    await write('New version');
    assert.equal(
      String(
        (await h.db.query('SELECT value FROM collection_change_clock')).rows[0]
          .value,
      ),
      String(clock),
      'unchanged writes do not publish changes',
    );
  } finally {
    await h.close();
  }
});

test('failed collection batches retain evidence, explicit retry reuses durable data, and task edits stay dynamic', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Fixture',
      type: 'custom',
      url: 'https://fixture.example',
      code: 'export default async () => [];',
      config: {},
      enabled: false,
      intervalSeconds: 60,
    });
    const saved = await h.service.save({
      name: 'Consumer',
      enabled: true,
      onCollection: {},
      nodes: [
        node(
          'save',
          `await ctx.data.put('cache','key',{title:'cached',value:{text:'人工智能应用',tags:['银行']},text:'银行使用人工智能核验材料'}); throw new Error('fixture');`,
        ),
      ],
    });
    const collection = createCollectionStore(h.db),
      r = await collection.startRun(source);
    await collection.complete(
      r.id,
      source.id,
      [{ externalId: 'one', title: 'New' }],
      ['fixture'],
    );
    await h.service.tick();
    const first = (await h.service.get(saved.taskId)).runs[0];
    assert.equal((await h.settle(first.id)).run.status, 'failed');
    await h.service.tick();
    assert.equal(
      (await h.service.get(saved.taskId)).runs.length,
      1,
      'no automatic model retry loop',
    );
    const edited = await h.service.save(
      {
        ...saved.task.definition,
        nodes: [
          node(
            'save',
            `const cached=await ctx.data.get('cache','key'); return ctx.results.save('ok','result',cached);`,
          ),
        ],
      },
      saved.taskId,
      1,
    );
    const retried = await h.settle(
      (
        await h.service.start(saved.taskId, {
          revision: edited.revision,
          requestId: randomUUID(),
          retryRunId: first.id,
        })
      ).runId,
    );
    assert.equal(retried.run.status, 'succeeded');
    assert.equal(
      (retried.results[0].content as { title: string }).title,
      'cached',
    );
    assert.equal(
      (await h.service.dataList({ taskId: saved.taskId, query: '人工智能' }))
        .items.length,
      1,
      'full text finds records without a matching tag',
    );
    assert.equal(
      (
        await h.service.dataList({
          taskId: saved.taskId,
          where: { tags: ['银行'] },
        })
      ).items.length,
      1,
    );
    assert.equal(
      (await h.service.dataList({ taskId: saved.taskId, query: 'unrelated' }))
        .items.length,
      0,
    );
    assert.equal(
      (await h.service.getRun(first.id)).run.definition.nodes[0].code,
      saved.task.definition.nodes[0].code,
    );
  } finally {
    await h.close();
  }
});

test('deleting a source removes its data and leaves other workflow inputs and history intact', async () => {
  const h = await harness();
  try {
    const createSource = (name: string) =>
      h.engine.saveSource({
        name,
        type: 'custom',
        url: `https://${name}.example`,
        code: 'export default async () => [];',
        config: {},
        enabled: false,
        intervalSeconds: 60,
      });
    const removed = await createSource('removed');
    const retained = await createSource('retained');
    const unrelated = await createSource('unrelated');
    const mixed = await h.service.save({
      name: 'Both sources',
      enabled: true,
      onCollection: { sourceIds: [removed.id, retained.id] },
      nodes: [
        node(
          'collect',
          `
        const changes = ctx.event!.changes;
        await ctx.data.put('records', 'batch', { title: 'Workflow data', value: changes.length });
        if (changes.some(change => change.sourceId === '${removed.id}'))
          throw new Error('fixture retry');
        return changes;
      `,
        ),
      ],
    });
    const single = await h.service.save({
      name: 'One source only',
      enabled: true,
      onCollection: { sourceIds: [removed.id] },
      nodes: [node('collect', 'return ctx.event;')],
    });
    const collection = createCollectionStore(h.db);
    const collect = async (source: typeof removed, externalId: string) => {
      const run = await collection.startRun(source);
      await collection.complete(
        run.id,
        source.id,
        [{ externalId, title: externalId }],
        [],
      );
    };
    await collect(removed, 'deleted-input');
    await collect(retained, 'retry-input');
    await h.service.tick();
    const original = (await h.service.get(mixed.taskId)).runs[0];
    assert.equal((await h.settle(original.id)).run.status, 'failed');
    const singleRun = (await h.service.get(single.taskId)).runs[0];
    await h.settle(singleRun.id);
    await collect(removed, 'pending-deleted');
    await collect(retained, 'pending-retained');
    await collect(unrelated, 'out-of-scope');

    const conversations = createConversationStore(h.db);
    const repair = await conversations.create({
      kind: 'auto_repair',
      sourceId: removed.id,
      title: 'Repair',
    });
    await conversations.append(repair.id, 'assistant', 'Source diagnosis');
    await conversations.finish(repair.id, 'completed');
    const chat = await conversations.create({
      kind: 'internal_chat',
      sourceId: removed.id,
      title: 'Chat',
    });
    await h.secretStore.set(removed.id, { fixture_key: 'fixture-value' });
    const sources = createSourceService({
      engine: h.engine,
      locks: createLockManager(),
    });
    assert.deepEqual(await sources.delete(removed.id), { deleted: true });
    assert.equal(await collection.getSource(removed.id), undefined);
    assert.deepEqual(await collection.listItems(removed.id, 10, 0), []);
    assert.deepEqual(await collection.listRuns(removed.id, 10), []);
    assert.deepEqual(await h.secretStore.list(removed.id), []);
    assert.equal(
      (
        await h.db.query(
          'SELECT id FROM agent_messages WHERE conversation_id=$1',
          [repair.id],
        )
      ).rows.length,
      0,
    );
    assert.deepEqual(
      (
        await h.db.query(
          'SELECT id,source_id FROM agent_conversations WHERE id=ANY($1::uuid[])',
          [[repair.id, chat.id]],
        )
      ).rows,
      [{ id: chat.id, source_id: null }],
    );
    assert.equal(
      (
        await h.db.query(
          'SELECT sequence FROM collection_changes WHERE source_id=$1',
          [removed.id],
        )
      ).rows.length,
      0,
    );
    const detail = await h.service.get(mixed.taskId);
    assert.equal(detail.task.revision, mixed.revision);
    assert.deepEqual(detail.task.definition, mixed.task.definition);
    assert.deepEqual(
      (await h.service.get(single.taskId)).task.definition,
      single.task.definition,
    );
    assert.equal(
      (await h.service.dataList({ taskId: mixed.taskId })).items[0].value,
      2,
    );

    const retry = await h.service.start(mixed.taskId, {
      revision: mixed.revision,
      requestId: randomUUID(),
      retryRunId: original.id,
    });
    const retried = await h.settle(retry.runId);
    assert.equal(retried.run.status, 'succeeded');
    assert.deepEqual(
      retried.run.collectionEvent?.changes.map(({ sourceId }) => sourceId),
      [retained.id],
    );
    assert.deepEqual(
      (await h.service.getRun(original.id)).run.collectionEvent?.changes.map(
        ({ sourceId }) => sourceId,
      ),
      [removed.id, retained.id],
    );
    await h.service.tick();
    const next = (await h.service.get(mixed.taskId)).runs.find(
      (run) => run.id !== retry.runId && run.id !== original.id,
    )!;
    const finished = await h.settle(next.id);
    assert.equal(finished.run.status, 'succeeded');
    assert.deepEqual(
      finished.run.collectionEvent?.changes.map(({ sourceId }) => sourceId),
      [retained.id],
    );
    assert.equal((await h.service.get(single.taskId)).runs.length, 1);
  } finally {
    await h.close();
  }
});

test('paused collection subscriptions retain matching events and scope edits begin at the current position', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Subscribed',
      type: 'custom',
      url: 'https://subscribed.example',
      code: 'export default async () => [];',
      enabled: false,
    });
    const other = await h.engine.saveSource({
      name: 'Other',
      type: 'custom',
      url: 'https://other.example',
      code: 'export default async () => [];',
      enabled: false,
    });
    const collection = createCollectionStore(h.db);
    const write = async (s: typeof source, title: string) => {
      const run = await collection.startRun(s);
      await collection.complete(
        run.id,
        s.id,
        [{ externalId: 'one', title }],
        [],
      );
    };
    const saved = await h.service.save({
      name: 'Paused subscriber',
      enabled: false,
      onCollection: { sourceIds: [source.id], onlyNew: true },
      nodes: [node('read', 'return ctx.event;')],
    });
    const peer = await h.service.save({
      name: 'Other subscriber',
      enabled: false,
      onCollection: { sourceIds: [other.id] },
      nodes: [node('read', 'return ctx.event;')],
    });
    await write(source, 'First collected');
    await write(source, 'Update excluded by the subscription');
    await write(other, 'Different source');
    await h.service.tick();
    // History maintenance has its own cadence; a scheduler tick need not prune.
    await h.store.pruneChanges();
    assert.deepEqual(
      (
        await h.db.query(
          'SELECT source_id,is_new FROM collection_changes ORDER BY sequence',
        )
      ).rows,
      [
        { source_id: source.id, is_new: true },
        { source_id: other.id, is_new: true },
      ],
    );
    await h.settle((await h.start(peer.taskId, peer.revision)).runId);
    for (let attempt = 0; attempt < 100; attempt++) {
      await h.service.tick();
      await h.store.pruneChanges();
      const { rows } = await h.db.query(
        'SELECT source_id FROM collection_changes ORDER BY sequence',
      );
      if (rows.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(
      (await h.db.query('SELECT source_id FROM collection_changes')).rows,
      [{ source_id: source.id }],
    );
    const before = await h.service.get(saved.taskId);
    assert.equal(before.collectionBacklog?.count, 1);
    assert.ok(before.collectionBacklog?.oldestAt);
    const afterExistingCommit = new Date(
      Date.parse(before.collectionBacklog!.oldestAt!) + 1000,
    ).toISOString();
    const batchEdit = await h.service.save(
      {
        ...before.task.definition,
        onCollection: {
          ...before.task.definition.onCollection,
          committedSince: afterExistingCommit,
          batchSize: 1,
        },
      },
      saved.taskId,
      before.task.revision,
    );
    assert.equal(batchEdit.task.collectionCursor, before.task.collectionCursor);
    assert.equal(
      (await h.service.get(saved.taskId)).collectionBacklog?.count,
      0,
    );
    await assert.rejects(h.start(saved.taskId, batchEdit.revision), {
      code: 'TASK_NO_ITEMS',
    });
    assert.equal((await collection.listItems(source.id, 20, 0)).length, 1);
    const scopeEdit = await h.service.save(
      {
        ...batchEdit.task.definition,
        onCollection: {
          ...batchEdit.task.definition.onCollection,
          sourceIds: [other.id],
        },
      },
      saved.taskId,
      batchEdit.revision,
    );
    assert.ok(
      BigInt(scopeEdit.task.collectionCursor) >
        BigInt(before.task.collectionCursor),
    );
    await h.service.tick();
    await h.store.pruneChanges();
    assert.deepEqual((await h.service.get(saved.taskId)).collectionBacklog, {
      count: 0,
      hasMore: false,
      oldestAt: null,
    });
    assert.equal(
      (await h.db.query('SELECT sequence FROM collection_changes')).rows.length,
      0,
    );
  } finally {
    await h.close();
  }
});

test('collection tasks can acknowledge each event when the run starts and continue after failure', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Fixture',
      type: 'custom',
      url: 'https://fixture.example',
      code: 'export default async () => [];',
      enabled: false,
    });
    const saved = await h.service.save({
      name: 'Single delivery',
      enabled: true,
      onCollection: { batchSize: 1 },
      nodes: [
        node(
          'check',
          "return ctx.fail('TASK_FIXTURE_FAILED', 'Fixture failure');",
        ),
      ],
    });
    const collection = createCollectionStore(h.db);
    const run = await collection.startRun(source);
    await collection.complete(
      run.id,
      source.id,
      [
        { externalId: 'one', title: 'First' },
        { externalId: 'two', title: 'Second' },
      ],
      [],
    );
    for (let count = 1; count <= 2; count++) {
      let snapshot = await h.service.get(saved.taskId);
      for (
        let attempt = 0;
        snapshot.runs.length < count && attempt < 100;
        attempt++
      ) {
        await h.service.tick();
        snapshot = await h.service.get(saved.taskId);
        if (snapshot.runs.length < count)
          await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(snapshot.runs.length, count);
      const failed = (await h.settle(snapshot.runs[0].id)).run;
      assert.equal(failed.status, 'failed');
      assert.equal(failed.errorCode, 'TASK_FIXTURE_FAILED');
      assert.equal(
        snapshot.task.collectionCursor,
        failed.collectionEvent?.through,
      );
    }
    await h.service.tick();
    const after = await h.service.get(saved.taskId);
    assert.equal(after.runs.length, 2);
    assert.equal(after.collectionBacklog?.count, 0);
  } finally {
    await h.close();
  }
});

test('durable data is task-owned; deleted and overwritten keys do not leak across tasks or runs', async () => {
  const h = await harness();
  try {
    const a = await h.service.save({
      name: 'A',
      nodes: [
        node(
          'write',
          `await ctx.data.put('records','key',{title:'one',value:1}); return ctx.data.put('records','key',{title:'two',value:2});`,
        ),
      ],
    });
    await h.settle((await h.start(a.taskId)).runId);
    const b = await h.service.save({
      name: 'B',
      nodes: [node('read', `return ctx.data.get('records','key');`)],
    });
    assert.equal(
      (await h.settle((await h.start(b.taskId)).runId)).run.steps[0].output,
      null,
    );
    assert.equal(
      (await h.service.dataList({ taskId: a.taskId })).items.length,
      1,
    );
    assert.equal(
      (await h.service.dataGet(a.taskId, 'records', 'key'))!.value,
      2,
    );
    const updated = await h.service.save(
      {
        ...a.task.definition,
        nodes: [node('delete', `return ctx.data.delete('records','key');`)],
      },
      a.taskId,
      1,
    );
    await h.settle((await h.start(a.taskId, updated.revision)).runId);
    assert.equal(await h.service.dataGet(a.taskId, 'records', 'key'), null);
  } finally {
    await h.close();
  }
});

test('collection change publication rolls back with the item transaction; inherited message kinds do not enter document tasks', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Messages',
      type: 'custom',
      contentKind: 'message',
      url: 'https://fixture.example',
      code: 'export default async () => [];',
      config: {},
      enabled: false,
      intervalSeconds: 60,
    });
    const saved = await h.service.save({
      name: 'Documents',
      enabled: true,
      onCollection: {},
      nodes: [node('read', 'return ctx.event;')],
    });
    const collection = createCollectionStore(h.db),
      r = await collection.startRun(source);
    await collection.complete(
      r.id,
      source.id,
      [{ externalId: 'one', content: 'message' }],
      [],
    );
    const event = (await h.db.query('SELECT * FROM collection_changes'))
      .rows[0];
    assert.equal(event.content_kind, 'message');
    const clock = String(
      (await h.db.query('SELECT value FROM collection_change_clock')).rows[0]
        .value,
    );
    await assert.rejects(
      h.db.transaction(async (tx) => {
        await tx.query(
          "UPDATE collected_items SET content_hash='new-revision' WHERE id=$1",
          [event.item_id],
        );
        throw new Error('rollback');
      }),
    );
    assert.equal(
      String(
        (await h.db.query('SELECT value FROM collection_change_clock')).rows[0]
          .value,
      ),
      clock,
    );
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, 0);
    assert.equal(
      (await h.service.get(saved.taskId)).task.collectionCursor,
      clock,
    );
  } finally {
    await h.close();
  }
});

test('task tool bridge uses JSON semantics for optional undefined fields in host results', async () => {
  const h = await harness();
  try {
    h.tools.invoke = async () => ({
      contentKind: 'document',
      optional: undefined,
      nested: { missing: undefined },
    });
    const saved = await h.service.save({
      name: 'JSON bridge',
      nodes: [
        {
          ...node(
            'read',
            "return ctx.tools.call('sources_get', {id:'11111111-1111-4111-8111-111111111111'});",
          ),
          tools: ['sources_get'],
        },
      ],
    });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(done.run.status, 'succeeded');
    assert.deepEqual(done.run.steps[0].output, {
      contentKind: 'document',
      nested: {},
    });
  } finally {
    await h.close();
  }
});

test('dynamic steps report a safe explicit failure and cannot turn it into success by catching the bridge error', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Validation',
      nodes: [
        node(
          'validate',
          "await ctx.fail('TASK_MODEL_COUNT_INVALID','模型返回数量与输入不一致，请检查上一节点输出。').catch(() => null); return 123;",
        ),
        node('publish', 'return 1;', ['validate']),
      ],
    });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(done.run.status, 'failed');
    assert.equal(done.run.steps[0].errorCode, 'TASK_MODEL_COUNT_INVALID');
    assert.equal(
      done.run.steps[0].errorMessage,
      '模型返回数量与输入不一致，请检查上一节点输出。',
    );
    assert.equal(done.run.steps[1].status, 'skipped');
  } finally {
    await h.close();
  }
});

test('task presentation metadata is saved with the same executable definition and immutable run snapshot', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Records',
      datasets: [
        {
          name: 'records',
          title: '处理结果',
          columns: [
            {
              field: 'status',
              label: '状态',
              valueLabels: { ready: '已完成' },
            },
          ],
        },
      ],
      nodes: [
        {
          ...node('read', 'return { count:2, internal:42 };'),
          description: '读取记录',
          outputFields: ['count'],
        },
      ],
    });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(done.run.definition.datasets[0].title, '处理结果');
    assert.deepEqual(done.run.definition.nodes[0].outputFields, ['count']);
    assert.deepEqual(done.run.steps[0].output, { count: 2, internal: 42 });
  } finally {
    await h.close();
  }
});

test('invalid data write arguments explain their field and limit without echoing the input', async () => {
  const h = await harness();
  try {
    const task = await h.service.save({
      name: 'Invalid label',
      nodes: [
        node(
          'publish',
          "return ctx.data.put('records','one',{title:'sensitive-fixture-value'.repeat(30),value:{body:'preserved'}});",
        ),
      ],
    });
    const done = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(done.run.steps[0].errorCode, 'TASK_DATA_INVALID');
    assert.match(done.run.steps[0].errorMessage!, /显示标题.*300/);
    assert.ok(
      !done.run.steps[0].errorMessage!.includes('sensitive-fixture-value'),
    );
    assert.equal(
      (await h.service.dataList({ taskId: task.taskId })).items.length,
      0,
    );
  } finally {
    await h.close();
  }
});

test('contracts route real branches, bind available outputs and isolate per-item failures', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Routing and aggregation',
      input: [2, -1, 4],
      nodes: [
        node('route', 'return {route:"process",batch:ctx.input};'),
        {
          ...node('cached', 'return "cached";', ['route']),
          when: { nodeId: 'route', path: 'route', equals: 'cached' },
        },
        {
          ...node(
            'each',
            'const value=ctx.input as number; if(value<0)return ctx.fail("TASK_ITEM_INVALID","观测值必须非负"); await ctx.results.save("row","观测结果",value); return value*2;',
            ['route'],
          ),
          when: { nodeId: 'route', path: 'route', equals: 'process' },
          forEach: {
            source: { source: 'step', nodeId: 'route', path: 'batch' },
            onError: 'continue',
          },
          inputSchema: { type: 'number' },
          outputSchema: { type: 'number' },
        },
        {
          ...node(
            'merge',
            'return {processed:ctx.steps.each??null,cached:ctx.steps.cached??null,input:ctx.input};',
            ['cached', 'each'],
          ),
          join: 'any',
          bindings: {
            route: { source: 'step', nodeId: 'each', path: 'succeeded' },
          },
        },
      ],
    });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(done.run.status, 'succeeded');
    assert.equal(done.run.steps[1].status, 'skipped');
    assert.equal(done.run.steps[1].skipReason, '条件未满足');
    const each = done.run.steps[2];
    assert.equal(each.status, 'succeeded');
    assert.deepEqual(
      each.iterations!.map((i) => i.status),
      ['succeeded', 'failed', 'succeeded'],
    );
    assert.equal(each.iterations![1].errorCode, 'TASK_ITEM_INVALID');
    assert.equal(each.iterations![1].errorMessage, '观测值必须非负');
    assert.equal(each.errorMessage, undefined);
    assert.equal(done.run.itemFailures, 1);
    assert.equal((await h.service.get(saved.taskId)).runs[0].itemFailures, 1);
    assert.deepEqual(
      (done.run.steps[3].output as Record<string, unknown>).input,
      { route: 2 },
    );
    assert.deepEqual(
      done.results.map((r) => r.key),
      ['0:row', '2:row'],
    );
    assert.equal(done.run.definition.nodes[2].forEach!.onError, 'continue');
    await assert.rejects(
      h.service.save({
        name: 'Bad dependency',
        nodes: [
          {
            ...node('a'),
            bindings: { missing: { source: 'step', nodeId: 'b' } },
          },
        ],
      }),
      { code: 'TASK_GRAPH_INVALID' },
    );
    await assert.rejects(
      h.service.save({
        name: 'Unknown schema',
        nodes: [
          { ...node('a'), outputSchema: { $ref: 'https://example.com' } },
        ],
      }),
      { code: 'DATA_SCHEMA_INVALID' },
    );
  } finally {
    await h.close();
  }
});

test('skipped step names cannot inherit an output or silently erase required bindings', async () => {
  const h = await harness();
  try {
    for (const producer of ['unavailable', 'constructor']) {
      const saved = await h.service.save({
        name: 'Unavailable output binding fixture', input: false,
        nodes: [
          node('gate'),
          { ...node(producer, 'return 42;', ['gate']), when: { nodeId: 'gate', equals: true } },
          node('available', 'return 1;', ['gate']),
          {
            ...node('merge', "await ctx.data.put('checks','merge',{title:'Bound input',value:ctx.input});return ctx.input;", [producer, 'available']),
            join: 'any', bindings: { value: { source: 'step', nodeId: producer } },
          },
        ],
      });
      const failed = await h.settle((await h.start(saved.taskId)).runId);
      assert.equal(failed.run.status, 'failed', producer);
      assert.equal(failed.run.errorCode, 'TASK_BINDING_MISSING');
      assert.equal(failed.run.steps.find(s => s.nodeId === producer)?.status, 'skipped');
      assert.equal(failed.run.steps.find(s => s.nodeId === 'merge')?.output, null);
      assert.equal((await h.service.dataList({ taskId: saved.taskId })).items.length, 0);

      // These names remain valid when their actual producer executes.
      const completed = await h.settle((await h.start(saved.taskId, saved.revision, true)).runId);
      assert.equal(completed.run.status, 'succeeded');
      assert.deepEqual(completed.run.steps.find(s => s.nodeId === 'merge')?.output, { value: 42 });
      assert.deepEqual((await h.service.dataList({ taskId: saved.taskId })).items[0]?.value, { value: 42 });
    }
  } finally { await h.close(); }
});

test('input/output validation and skipped dependencies have explicit execution semantics', async () => {
  const h = await harness();
  try {
    const task = await h.service.save({
      name: 'Typed workflow',
      inputSchema: { type: 'number' },
      input: 1,
      nodes: [
        {
          ...node('a', 'return "bad output";'),
          outputSchema: { type: 'integer' },
        },
      ],
    });
    await assert.rejects(h.start(task.taskId, 1, 'bad input'), {
      code: 'TASK_INPUT_INVALID',
    });
    const done = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(done.run.steps[0].errorCode, 'TASK_OUTPUT_INVALID');
    const empty = await h.service.save({
      name: 'Empty batch',
      input: [],
      nodes: [
        {
          ...node('a'),
          forEach: { source: { source: 'input' }, onError: 'stop' },
        },
      ],
    });
    const result = await h.settle((await h.start(empty.taskId)).runId);
    assert.deepEqual(result.run.steps[0].output, {
      items: [],
      succeeded: 0,
      failed: 0,
    });
  } finally {
    await h.close();
  }
});

test('table subscriptions compose independent workflows with stable snapshots, idempotence and explicit retry', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: '观测输入',
      schema: {
        type: 'object',
        properties: { value: { type: 'integer' } },
        required: ['value'],
      },
    });
    await h.tables.putRow('observations', 'old', { value: 1 });
    const saved = await h.service.save({
      name: 'Consume table',
      onTable: { tableId: 'observations', batchSize: 2 },
      enabled: true,
      nodes: [
        {
          ...node(
            'consume',
            'const row=ctx.input as {key:string;value:Json}; await ctx.data.put("processed",row.key,{title:row.key,value:row.value});return row.value;',
          ),
          forEach: {
            source: { source: 'event', path: 'changes' },
            onError: 'stop',
          },
        },
      ],
    });
    await assert.rejects(h.start(saved.taskId), { code: 'TASK_NO_ITEMS' });
    await h.tables.putRow('observations', 'one', { value: 2 });
    await h.tables.putRow('observations', 'one', { value: 3 });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(done.run.status, 'succeeded');
    assert.deepEqual(
      done.run.tableEvent!.changes.map((c) => c.value),
      [{ value: 2 }, { value: 3 }],
    );
    assert.deepEqual(
      (await h.service.dataGet(saved.taskId, 'processed', 'one'))!.value,
      { value: 3 },
    );
    await h.tables.putRow('observations', 'one', { value: 3 });
    await assert.rejects(h.start(saved.taskId), { code: 'TASK_NO_ITEMS' });
    const broken = await h.service.save(
      {
        ...saved.task.definition,
        nodes: [
          node('consume', 'return ctx.fail("TASK_FIXTURE_FAILED","待修正");'),
        ],
      },
      saved.taskId,
      1,
    );
    await h.tables.deleteRow('observations', 'one');
    const failed = await h.settle(
      (await h.start(saved.taskId, broken.revision)).runId,
    );
    assert.equal(failed.run.status, 'failed');
    const fixed = await h.service.save(
      {
        ...saved.task.definition,
        nodes: [node('consume', 'return ctx.tableEvent;')],
      },
      saved.taskId,
      broken.revision,
    );
    const retried = await h.settle(
      (
        await h.service.start(saved.taskId, {
          revision: fixed.revision,
          requestId: randomUUID(),
          retryRunId: failed.run.id,
        })
      ).runId,
    );
    assert.equal(retried.run.tableEvent!.changes[0].operation, 'delete');
    assert.deepEqual(retried.run.tableEvent!.changes[0].value, { value: 3 });
    await h.service.delete(saved.taskId, fixed.revision);
    assert.equal((await h.tables.get('observations')).title, '观测输入');
  } finally {
    await h.close();
  }
});

test('recent table subscriptions preserve receipts across ordering edits and serve the old backlog every fourth batch', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: 'Observations',
      schema: {
        type: 'object',
        properties: { value: { type: 'integer' } },
        required: ['value'],
      },
    });
    let saved = await h.service.save({
      name: 'Fair table input',
      onTable: {
        tableId: 'observations',
        batchSize: 2,
        recentWindowSeconds: 3600,
      },
      nodes: [node('read', 'return ctx.tableEvent;')],
    });
    for (let i = 0; i < 12; i++)
      await h.tables.putRow('observations', 'old-' + i, { value: i });
    await h.db.query(
      "UPDATE data_changes SET created_at=clock_timestamp()-interval '2 hours' WHERE table_id='observations'",
    );
    for (let i = 0; i < 6; i++)
      await h.tables.putRow('observations', 'new-' + i, { value: i });
    assert.equal((await h.service.get(saved.taskId)).tableBacklog!.count, 18);
    const initialCursor = (await h.store.get(saved.taskId))!.tableCursor;
    const seen: string[] = [];
    const consume = async () => {
      const result = await h.settle(
        (await h.start(saved.taskId, saved.revision)).runId,
      );
      assert.equal(result.run.status, 'succeeded');
      seen.push(...result.run.tableEvent!.changes.map((c) => c.key));
      return result.run.tableEvent!;
    };
    assert.deepEqual(
      (await consume()).changes.map((c) => c.key),
      ['new-4', 'new-5'],
    );
    assert.equal((await h.store.get(saved.taskId))!.tableCursor, initialCursor);
    assert.equal((await h.service.get(saved.taskId)).tableBacklog!.count, 16);
    saved = await h.service.save(
      {
        ...saved.task.definition,
        onTable: {
          ...saved.task.definition.onTable!,
          recentWindowSeconds: 1800,
        },
      },
      saved.taskId,
      saved.revision,
    );
    assert.equal((await h.store.get(saved.taskId))!.tableCursor, initialCursor);
    assert.equal(
      (
        await h.db.query(
          'SELECT * FROM table_priority_receipts WHERE task_id=$1',
          [saved.taskId],
        )
      ).rows.length,
      2,
    );
    const restartedStore = createTaskStore(h.db);
    assert.deepEqual(
      (await restartedStore.tableEvent(
        (await restartedStore.get(saved.taskId))!,
      ))!.changes.map((c) => c.key),
      ['new-2', 'new-3'],
    );
    await consume();
    await consume();
    const oldest = await consume();
    assert.equal(oldest.priority, undefined);
    assert.deepEqual(
      oldest.changes.map((c) => c.key),
      ['old-0', 'old-1'],
    );
    await h.store.pruneChanges();
    while ((await h.service.get(saved.taskId)).tableBacklog!.count)
      await consume();
    await assert.rejects(h.start(saved.taskId, saved.revision), {
      code: 'TASK_NO_ITEMS',
    });
    assert.equal(new Set(seen).size, 18);
    assert.equal(seen.length, 18);
    assert.equal(
      (
        await h.db.query(
          'SELECT * FROM table_priority_receipts WHERE task_id=$1',
          [saved.taskId],
        )
      ).rows.length,
      0,
    );
    assert.deepEqual((await h.service.get(saved.taskId)).tableBacklog, {
      count: 0,
      hasMore: false,
      oldestAt: null,
    });
  } finally {
    await h.close();
  }
});

test('failed table priority batches leave newer inputs eligible and support explicit snapshot retry', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: 'Observations',
      schema: {
        type: 'object',
        properties: { value: { type: 'integer' } },
        required: ['value'],
      },
    });
    let saved = await h.service.save({
      name: 'Retry table input',
      onTable: {
        tableId: 'observations',
        batchSize: 2,
        recentWindowSeconds: 3600,
      },
      nodes: [node('read', "return ctx.fail('FIXTURE_FAILED','fixture');")],
    });
    await h.tables.putRow('observations', 'a', { value: 1 });
    await h.tables.putRow('observations', 'b', { value: 2 });
    const failed = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(failed.run.status, 'failed');
    await h.tables.putRow('observations', 'a', { value: 3 });
    await h.tables.deleteRow('observations', 'b');
    saved = await h.service.save(
      {
        ...saved.task.definition,
        nodes: [node('read', 'return ctx.tableEvent;')],
      },
      saved.taskId,
      saved.revision,
    );
    const retried = await h.settle(
      (
        await h.service.start(saved.taskId, {
          revision: saved.revision,
          requestId: randomUUID(),
          retryRunId: failed.run.id,
        })
      ).runId,
    );
    assert.equal(retried.run.status, 'succeeded');
    assert.equal(retried.run.retryOfRunId, failed.run.id);
    assert.equal((await h.service.getRun(failed.run.id)).run.status, 'failed');
    assert.deepEqual(retried.run.tableEvent, failed.run.tableEvent);
    assert.equal((await h.service.get(saved.taskId)).tableBacklog!.count, 2);
    const next = await h.settle(
      (await h.start(saved.taskId, saved.revision)).runId,
    );
    assert.deepEqual(
      next.run.tableEvent!.changes.map((c) => ({
        key: c.key,
        operation: c.operation,
        value: c.value,
      })),
      [
        { key: 'a', operation: 'put', value: { value: 3 } },
        { key: 'b', operation: 'delete', value: { value: 2 } },
      ],
    );
    await assert.rejects(h.start(saved.taskId, saved.revision), {
      code: 'TASK_NO_ITEMS',
    });
  } finally {
    await h.close();
  }
});

test('changing table operation scope discards only the old subscription receipts and cannot acknowledge new-scope work', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: 'Observations',
      schema: {
        type: 'object',
        properties: { value: { type: 'integer' } },
        required: ['value'],
      },
    });
    let saved = await h.service.save({
      name: 'Scoped table input',
      onTable: {
        tableId: 'observations',
        operations: ['put'],
        batchSize: 1,
        recentWindowSeconds: 3600,
      },
      nodes: [node('read', 'return ctx.tableEvent;')],
    });
    await h.tables.putRow('observations', 'a', { value: 1 });
    await h.tables.putRow('observations', 'b', { value: 2 });
    const first = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(
      (
        await h.db.query(
          'SELECT * FROM table_priority_receipts WHERE task_id=$1',
          [saved.taskId],
        )
      ).rows.length,
      1,
    );
    saved = await h.service.save(
      {
        ...saved.task.definition,
        onTable: { ...saved.task.definition.onTable!, operations: ['delete'] },
      },
      saved.taskId,
      saved.revision,
    );
    const cursor = (await h.store.get(saved.taskId))!.tableCursor;
    assert.equal(
      (
        await h.db.query(
          'SELECT * FROM table_priority_receipts WHERE task_id=$1',
          [saved.taskId],
        )
      ).rows.length,
      0,
    );
    await h.tables.deleteRow('observations', 'a');
    await h.store.insertRun({
      ...first.run,
      id: randomUUID(),
      requestId: randomUUID(),
      status: 'running',
      finishedAt: null,
    });
    await h.store.recover();
    assert.equal((await h.store.get(saved.taskId))!.tableCursor, cursor);
    const second = await h.settle(
      (await h.start(saved.taskId, saved.revision)).runId,
    );
    assert.equal(second.run.tableEvent!.changes[0].operation, 'delete');
    assert.equal(second.run.tableEvent!.changes[0].key, 'a');
  } finally {
    await h.close();
  }
});

test('table backlog reads are bounded and count events rather than overwriting row versions', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: 'Observations',
      schema: { type: 'object' },
    });
    const saved = await h.service.save({
      name: 'Large backlog',
      onTable: { tableId: 'observations' },
      nodes: [node('read')],
    });
    await h.db.query(
      "INSERT INTO data_rows(table_id,key,value) SELECT 'observations',n::text,jsonb_build_object('value',n) FROM generate_series(1,1005) n",
    );
    const count = (await h.service.get(saved.taskId)).tableBacklog!;
    assert.equal(count.count, 1000);
    assert.equal(count.hasMore, true);
    assert.ok(count.oldestAt);
  } finally {
    await h.close();
  }
});

test('interrupted table priority runs retain their input for explicit retry while new changes continue', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: 'Observations',
      schema: { type: 'object' },
    });
    const saved = await h.service.save({
      name: 'Resume table input',
      onTable: {
        tableId: 'observations',
        batchSize: 1,
        recentWindowSeconds: 3600,
      },
      nodes: [node('read', 'return ctx.tableEvent;')],
    });
    await h.tables.putRow('observations', 'old', { value: 1 });
    const first = await h.settle((await h.start(saved.taskId)).runId);
    await h.tables.putRow('observations', 'interrupted', { value: 2 });
    const snapshot = await h.store.tableEvent(
      (await h.store.get(saved.taskId))!,
    );
    const interrupted = {
      ...first.run,
      id: randomUUID(),
      requestId: randomUUID(),
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      tableEvent: snapshot,
    };
    await h.store.insertRun(interrupted);
    await h.store.recover();
    await h.tables.putRow('observations', 'newer', { value: 3 });
    const restarted = createTaskStore(h.db),
      task = (await restarted.get(saved.taskId))!;
    assert.equal((await restarted.tableEvent(task))?.changes[0].key, 'newer');
    const latest = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(latest.run.tableEvent!.changes[0].key, 'newer');
    const resumed = await h.settle(
      (
        await h.service.start(saved.taskId, {
          revision: saved.revision,
          requestId: randomUUID(),
          retryRunId: interrupted.id,
        })
      ).runId,
    );
    assert.deepEqual(resumed.run.tableEvent, snapshot);
    assert.equal(resumed.run.retryOfRunId, interrupted.id);
    await assert.rejects(h.start(saved.taskId), { code: 'TASK_NO_ITEMS' });
  } finally {
    await h.close();
  }
});

test('large priority table snapshots retain the newest fitting changes without acknowledging truncated rows', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'observations',
      title: 'Observations',
      schema: { type: 'object' },
    });
    const saved = await h.service.save({
      name: 'Bounded table input',
      onTable: {
        tableId: 'observations',
        batchSize: 3,
        recentWindowSeconds: 3600,
      },
      nodes: [node('read', 'return ctx.tableEvent;')],
    });
    for (let i = 0; i < 3; i++)
      await h.tables.putRow('observations', 'large-' + i, {
        text: 'x'.repeat(220000),
      });
    const first = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(first.run.status, 'succeeded');
    assert.deepEqual(
      first.run.tableEvent!.changes.map((c) => c.key),
      ['large-2'],
    );
    assert.equal((await h.service.get(saved.taskId)).tableBacklog!.count, 2);
    const second = await h.settle((await h.start(saved.taskId)).runId);
    assert.deepEqual(
      second.run.tableEvent!.changes.map((c) => c.key),
      ['large-1'],
    );
    const third = await h.settle((await h.start(saved.taskId)).runId);
    assert.deepEqual(
      third.run.tableEvent!.changes.map((c) => c.key),
      ['large-0'],
    );
    await assert.rejects(h.start(saved.taskId), { code: 'TASK_NO_ITEMS' });
  } finally {
    await h.close();
  }
});

test('runtime table creation and writes require both declared tools and resource grants', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Runtime-owned table',
      nodes: [
        {
          ...node(
            'create',
            `await ctx.tools.call('tables_save',{definition:{id:'created_at_runtime',title:'运行产物',schema:{type:'object',properties:{amount:{type:'integer'}},required:['amount']}}});return ctx.tools.call('table_rows_put',{tableId:'created_at_runtime',key:'one',value:{amount:4}});`,
          ),
          tools: ['tables_save', 'table_rows_put'],
          createTables: true,
        },
      ],
    });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.equal(done.run.status, 'succeeded');
    assert.deepEqual(
      (await h.tables.getRow('created_at_runtime', 'one'))!.value,
      { amount: 4 },
    );
    const denied = await h.service.save({
      name: 'Undeclared table access',
      nodes: [
        {
          ...node(
            'write',
            `return ctx.tools.call('table_rows_put',{tableId:'created_at_runtime',key:'one',value:{amount:99}});`,
          ),
          tools: ['table_rows_put'],
          tables: [{ id: 'created_at_runtime', access: 'read' }],
        },
      ],
    });
    const failed = await h.settle((await h.start(denied.taskId)).runId);
    assert.equal(failed.run.steps[0].errorCode, 'TASK_RESOURCE_DENIED');
    assert.deepEqual(
      (await h.tables.getRow('created_at_runtime', 'one'))!.value,
      { amount: 4 },
    );
    await h.service.delete(saved.taskId, saved.revision);
    assert.ok(await h.tables.get('created_at_runtime'));
  } finally {
    await h.close();
  }
});

test('task browsers are anonymous, run-owned and cleaned up on both success and failure', async () => {
  const h = await harness();
  try {
    const allowed = await h.service.save({
      name: 'Anonymous research',
      nodes: [
        {
          ...node(
            'open',
            "return ctx.tools.call('browser_session_open',{url:'https://example.com'});",
          ),
          tools: ['browser_session_open'],
        },
      ],
    });
    const done = await h.settle((await h.start(allowed.taskId)).runId);
    assert.equal(done.run.status, 'succeeded');
    assert.deepEqual(h.browserOwners, [`task:${done.run.id}`]);
    const denied = await h.service.save({
      name: 'No credential injection',
      nodes: [
        {
          ...node(
            'open',
            `return ctx.tools.call('browser_session_open',{sourceId:'${randomUUID()}',url:'https://example.com'});`,
          ),
          tools: ['browser_session_open'],
        },
      ],
    });
    const failed = await h.settle((await h.start(denied.taskId)).runId);
    assert.equal(failed.run.steps[0].errorCode, 'TASK_RESOURCE_DENIED');
    await h.service.close();
    assert.deepEqual(
      h.cleanupCalls.sort(),
      [`task:${done.run.id}`, `task:${failed.run.id}`].sort(),
    );
    assert.equal(h.browserOwners.length, 1);
  } finally {
    await h.close();
  }
});

test('table-triggered authenticated browsers retain explicit source and frame grants', async () => {
  const h = await harness();
  const sourceId = randomUUID();
  const otherSourceId = randomUUID();
  try {
    await h.tables.save({
      id: 'browser_inputs',
      title: 'Browser inputs',
      schema: {
        type: 'object',
        properties: { sourceId: { type: 'string' } },
        required: ['sourceId'],
      },
    });
    const definition = {
      name: 'Process committed browser input',
      enabled: true,
      onTable: { tableId: 'browser_inputs', batchSize: 1 },
      nodes: [
        {
          ...node(
            'open',
            `const sourceId = (ctx.tableEvent!.changes[0].value as { sourceId: string }).sourceId; return ctx.tools.call('browser_session_open',{sourceId,url:'https://example.com'});`,
          ),
          tools: ['browser_session_open'],
          browserSourceIds: [sourceId],
        },
      ],
    };
    const saved = await h.service.save(definition);
    await h.tables.putRow('browser_inputs', 'allowed', { sourceId });
    const done = await h.settle(
      (
        await h.service.start(
          saved.taskId,
          { revision: saved.revision, requestId: randomUUID() },
          'table',
        )
      ).runId,
    );
    assert.equal(done.run.trigger, 'table');
    assert.equal(done.run.status, 'succeeded');
    assert.equal(h.browserOwners.length, 1);
    await h.tables.putRow('browser_inputs', 'denied', {
      sourceId: otherSourceId,
    });
    const denied = await h.settle(
      (
        await h.service.start(
          saved.taskId,
          { revision: saved.revision, requestId: randomUUID() },
          'table',
        )
      ).runId,
    );
    assert.equal(denied.run.errorCode, 'TASK_RESOURCE_DENIED');
    assert.equal(h.browserOwners.length, 1);
    for (const invalid of [
      { ...definition, nodes: [{ ...definition.nodes[0], tools: [] }] },
      { ...definition, onTable: undefined },
      {
        ...definition,
        onTable: undefined,
        onCollection: { sourceIds: [otherSourceId] },
      },
    ])
      await assert.rejects(h.service.save(invalid), {
        code: 'TASK_RESOURCE_DENIED',
      });
    const frames = await h.service.save({
      ...definition,
      nodes: [
        {
          ...definition.nodes[0],
          code: code(
            `return ctx.tools.call('browser_session_open',{sourceId:'${sourceId}',url:'https://example.com',frameOrigins:['https://ungranted.example.org']});`,
          ),
        },
      ],
    });
    const failed = await h.settle((await h.start(frames.taskId, 1, {})).runId);
    assert.equal(failed.run.errorCode, 'TASK_RESOURCE_DENIED');
    assert.equal(h.browserOwners.length, 1);
  } finally {
    await h.close();
  }
});

for (const mode of ['manual-event', 'manual-retry', 'automatic-retry'] as const) {
  test(`${mode} browsers retain the collection event source scope and canonical UUID grants`, async () => {
    const h = await harness();
    try {
      const source = await h.engine.saveSource({ name: 'Event source', type: 'custom', url: 'https://event.example', code: 'export default async()=>[];' });
      const other = await h.engine.saveSource({ name: 'Other subscribed source', type: 'custom', url: 'https://other.example', code: 'export default async()=>[];' });
      const openNode = (sourceId: string) => ({
        ...node('open', `return ctx.tools.call('browser_session_open',{sourceId:'${sourceId}',url:'https://event.example'});`),
        tools: ['browser_session_open'], browserSourceIds: [source.id, other.id],
      });
      const original = randomUUID();
      const outside = randomUUID();
      const rebound = mode==='manual-retry';
      let saved = await h.service.save({ name: 'Event browser scope', enabled: true,
        ...(rebound ? {resourceBindings:{sources:{[original]:source.id,[outside]:other.id}}}:{}),
        onCollection: { sourceIds: [source.id, other.id], batchSize: 1 }, nodes: [openNode(rebound?outside:other.id)] });
      const collection = createCollectionStore(h.db);
      const collected = await collection.startRun(source);
      await collection.complete(collected.id, source.id, [{ externalId: 'first', title: 'Event input' }], []);
      let started = await h.service.start(saved.taskId, { revision: saved.revision, requestId: randomUUID() }, mode === 'manual-event' ? 'manual' : 'collection');
      let denied = (await h.settle(started.runId)).run;
      assert.equal(denied.status, 'failed');
      assert.equal(denied.errorCode, 'TASK_RESOURCE_DENIED');
      if (mode !== 'manual-event') {
        if (mode === 'automatic-retry') await h.db.query("UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1", [denied.id]);
        started = await h.service.start(saved.taskId, { revision: saved.revision, requestId: randomUUID(), retryRunId: denied.id }, mode === 'automatic-retry' ? 'retry' : 'manual');
        denied = (await h.settle(started.runId)).run;
        assert.equal(denied.status, 'failed');
        assert.equal(denied.errorCode, 'TASK_RESOURCE_DENIED');
      }
      assert.equal(h.browserOwners.length, 0, 'a declared source outside this event must never receive an authenticated session');
      saved = await h.service.save({ ...saved.task.definition, nodes: [openNode((rebound?original:source.id).toUpperCase())] }, saved.taskId, saved.revision);
      const allowed = (await h.settle((await h.service.start(saved.taskId, { revision: saved.revision, requestId: randomUUID(), retryRunId: denied.id })).runId)).run;
      assert.equal(allowed.status, 'succeeded', 'the event source remains authorized, including an equivalent uppercase UUID');
      assert.equal(h.browserOwners.length, 1);
    } finally { await h.close(); }
  });
}

test('source-authenticated embedded frames require both source and explicit origin grants', async () => {
  const h = await harness();
  const sourceId = randomUUID();
  const origin = 'https://embedded.example.org';
  try {
    const definition = {
      name: 'Embedded source page',
      onCollection: { sourceIds: [sourceId] },
      nodes: [
        {
          ...node(
            'open',
            `return ctx.tools.call('browser_session_open',{sourceId:'${sourceId}',url:'https://example.com',frameOrigins:['${origin}']});`,
          ),
          tools: ['browser_session_open'],
          browserSourceIds: [sourceId],
        },
      ],
    };
    const denied = await h.service.save(definition);
    const failed = await h.settle((await h.start(denied.taskId, 1, {})).runId);
    assert.equal(failed.run.errorCode, 'TASK_RESOURCE_DENIED');
    assert.equal(h.browserOwners.length, 0);
    const allowed = await h.service.save({
      ...definition,
      nodes: [{ ...definition.nodes[0], browserFrameOrigins: [origin] }],
    });
    const done = await h.settle((await h.start(allowed.taskId, 1, {})).runId);
    assert.equal(done.run.status, 'succeeded');
    assert.equal(h.browserOwners.length, 1);
    await assert.rejects(
      h.service.save({
        ...definition,
        nodes: [
          {
            ...definition.nodes[0],
            browserSourceIds: [],
            browserFrameOrigins: [origin],
          },
        ],
      }),
      { code: 'TASK_RESOURCE_DENIED' },
    );
    await assert.rejects(
      h.service.save({
        ...definition,
        nodes: [
          { ...definition.nodes[0], browserFrameOrigins: [origin + '/path'] },
        ],
      }),
      { code: 'TASK_DEFINITION_INVALID' },
    );
  } finally {
    await h.close();
  }
});

test('a granted batch publisher delivers committed rows through the ordinary table subscription', async () => {
  const h = await harness();
  try {
    const publisher = await h.service.save({
      name: 'Batch publisher',
      nodes: [
        {
          ...node(
            'publish',
            `return ctx.tools.call('table_rows_apply',{tableId:'batch_observations',operations:[{operation:'put',key:'one',value:{amount:1}},{operation:'put',key:'two',value:{amount:2}}]});`,
          ),
          tools: ['table_rows_apply'],
          tables: [{ id: 'batch_observations', access: 'write' }],
        },
      ],
      enabled: true,
    });
    await h.tables.save({
      id: 'batch_observations',
      title: '批量观测',
      publisherTaskId: publisher.taskId,
      schema: {
        type: 'object',
        properties: { amount: { type: 'number' } },
        required: ['amount'],
      },
    });
    const subscriber = await h.service.save({
      name: 'Batch subscriber',
      enabled: true,
      onTable: { tableId: 'batch_observations', batchSize: 5 },
      nodes: [node('read', 'return ctx.tableEvent;')],
    });
    const first = await h.settle((await h.start(publisher.taskId)).runId);
    assert.equal(first.run.status, 'succeeded');
    const second = await h.settle((await h.start(subscriber.taskId)).runId);
    assert.equal(second.run.status, 'succeeded');
    assert.deepEqual(
      second.run.tableEvent!.changes.map(({ key, value }) => ({ key, value })),
      [
        { key: 'one', value: { amount: 1 } },
        { key: 'two', value: { amount: 2 } },
      ],
    );
    const repeated = await h.settle((await h.start(publisher.taskId)).runId);
    assert.equal(repeated.run.status, 'succeeded');
    await assert.rejects(h.start(subscriber.taskId), { code: 'TASK_NO_ITEMS' });
  } finally {
    await h.close();
  }
});

test('structured values survive the task bridge, results and durable datasets', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Generic sequence',
      input: { values: [1, 2, 3] },
      nodes: [
        node(
          'save',
          "await ctx.data.put('series','one',{title:'序列',value:ctx.input});await ctx.results.save('series','序列',ctx.input);return ctx.input;",
        ),
      ],
    });
    const done = await h.settle((await h.start(saved.taskId)).runId);
    assert.deepEqual(done.run.steps[0].output, { values: [1, 2, 3] });
    assert.deepEqual(done.results[0].content, { values: [1, 2, 3] });
    assert.deepEqual(
      (await h.service.dataGet(saved.taskId, 'series', 'one'))!.value,
      { values: [1, 2, 3] },
    );
  } finally {
    await h.close();
  }
});

test('priority sources publish ahead of backlog and their durable receipts prevent duplicate consumption', async () => {
  const h = await harness();
  try {
    const create = (name: string) =>
      h.engine.saveSource({
        name,
        type: 'custom',
        url: 'https://example.org/' + name,
        code: 'export default async () => [];',
        enabled: false,
      });
    const ordinary = await create('ordinary');
    const priority = await create('priority');
    const subscriptions = createCollectionStore(h.db);
    const processing = await h.service.save({
      name: 'Priority intake',
      enabled: false,
      onCollection: { batchSize: 1, prioritySourceIds: [priority.id] },
      nodes: [node('read', 'return ctx.event;')],
    });
    for (const source of [ordinary, priority]) {
      const run = await subscriptions.startRun(source);
      await subscriptions.complete(
        run.id,
        source.id,
        [{ externalId: 'one', title: source.name }],
        [],
      );
    }

    const before = await h.service.get(processing.taskId);
    assert.equal(before.collectionBacklog?.count, 2);
    const early = await h.settle((await h.start(processing.taskId)).runId);
    assert.equal(early.run.collectionEvent?.priority, true);
    assert.equal(early.run.collectionEvent?.changes[0].sourceId, priority.id);
    const after = await h.service.get(processing.taskId);
    assert.equal(after.task.collectionCursor, before.task.collectionCursor);
    assert.equal(after.collectionBacklog?.count, 1);

    const revised = await h.service.save(
      {
        ...after.task.definition,
        onCollection: { batchSize: 1 },
      },
      processing.taskId,
      processing.revision,
    );
    const beside = await h.settle(
      (await h.start(processing.taskId, revised.revision)).runId,
    );
    assert.equal(beside.run.collectionEvent?.changes[0].sourceId, ordinary.id);
    assert.equal(
      (await h.service.get(processing.taskId)).collectionBacklog?.count,
      0,
    );
    await assert.rejects(h.start(processing.taskId, revised.revision), {
      code: 'TASK_NO_ITEMS',
    });
  } finally {
    await h.close();
  }
});

test('task data supports bounded recent queries with stable ties, filtering and legacy key ordering', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'recent records',
      nodes: [
        node(
          'write',
          `for (const key of ctx.input as string[]) await ctx.data.put('records',key,{title:key,value:{tag:'kept'}}); return ctx.data.list({dataset:'records',orderBy:{field:'updatedAt'},limit:1});`,
        ),
      ],
    });
    const initial = (
      await h.settle((await h.start(saved.taskId, 1, ['z', 'a', 'm'])).runId)
    ).run;
    assert.equal(initial.status, 'succeeded');
    assert.equal(
      (initial.steps[0]!.output as { items: { key: string }[] }).items[0]!.key,
      'm',
    );
    await h.db.query(
      `UPDATE processing_data SET updated_at=CASE key WHEN 'z' THEN '2026-01-01T00:00:00Z'::timestamptz ELSE '2026-01-02T00:00:00Z'::timestamptz END WHERE task_id=$1`,
      [saved.taskId],
    );
    assert.deepEqual(
      (await h.service.dataList({ taskId: saved.taskId })).items.map(
        (x) => x.key,
      ),
      ['a', 'm', 'z'],
    );
    const query = {
      taskId: saved.taskId,
      dataset: 'records',
      where: { tag: 'kept' },
      orderBy: { field: 'updatedAt', direction: 'desc' },
      limit: 1,
    };
    const first = await h.service.dataList(query);
    assert.deepEqual(
      first.items.map((x) => x.key),
      ['a'],
    );
    assert.equal(first.nextOffset, 1);
    assert.deepEqual(
      (
        await h.service.dataList({ ...query, offset: first.nextOffset })
      ).items.map((x) => x.key),
      ['m'],
    );
    assert.deepEqual(
      (
        await h.service.dataList({
          ...query,
          orderBy: { field: 'updatedAt', direction: 'asc' },
        })
      ).items.map((x) => x.key),
      ['z'],
    );
    assert.equal(
      (await h.service.dataList({ ...query, where: { tag: 'absent' } })).items
        .length,
      0,
    );
    const updated = (
      await h.settle((await h.start(saved.taskId, 1, ['z'])).runId)
    ).run;
    assert.equal(updated.status, 'succeeded');
    assert.equal(
      (await h.service.dataList(query)).items[0]!.key,
      'z',
      'updating an existing key moves it into the recent sample',
    );
    await assert.rejects(
      h.service.dataList({ ...query, orderBy: { field: 'value.score' } }),
    );
  } finally {
    await h.close();
  }
});

test('explicit acknowledged-event replay keeps cursors and receipts while validating current scope and request identity', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Replay input',
      type: 'custom',
      url: 'https://example.org/replay',
      code: `export default async()=>[];`,
    });
    const other = await h.engine.saveSource({
      name: 'Other input',
      type: 'custom',
      url: 'https://example.org/other',
      code: `export default async()=>[];`,
    });
    const task = await h.service.save({
      name: 'Replay consumer',
      onCollection: {
        sourceIds: [source.id],
        batchSize: 1,
        onlyNew: true,
      },
      nodes: [
        node(
          'read',
          'return {replayed:ctx.event?.replayAcknowledged??false,itemIds:ctx.event?.changes.map(c=>c.itemId)??[]};',
        ),
      ],
    });
    const priority = await h.service.save({
      name: 'Priority consumer',
      onCollection: {
        sourceIds: [source.id],
        prioritySourceIds: [source.id],
        batchSize: 1,
      },
      nodes: [
        node(
          'read',
          'return {itemIds:ctx.event?.changes.map(c=>c.itemId)??[]};',
        ),
      ],
    });
    const collection = createCollectionStore(h.db);
    const collect = async (
      externalId: string,
      contentKind: 'document' | 'message' = 'document',
    ) => {
      const run = await collection.startRun(source);
      await collection.complete(
        run.id,
        source.id,
        [{ externalId, contentKind, title: externalId }],
        [],
      );
    };
    await collect('one');
    const item = (await h.engine.store.listItems(source.id, 10, 0))[0]!;
    assert.equal(
      (await h.settle((await h.start(task.taskId)).runId)).run.status,
      'succeeded',
    );
    assert.equal(
      (await h.settle((await h.start(priority.taskId)).runId)).run.status,
      'succeeded',
    );
    const cursor = (await h.service.get(task.taskId)).task.collectionCursor;
    const priorityCursor = (await h.service.get(priority.taskId)).task
      .collectionCursor;
    const receipts = async () =>
      Number(
        (
          await h.db.query(
            'SELECT count(*) AS n FROM collection_priority_receipts WHERE task_id=$1',
            [priority.taskId],
          )
        ).rows[0]!.n,
      );
    const receiptCount = await receipts();
    assert.equal(receiptCount, 1);
    await collect('two');
    await collect('message', 'message');
    await assert.rejects(
      h.service.start(task.taskId, {
        revision: 1,
        requestId: randomUUID(),
        collectionItemIds: [item.id],
      }),
      { code: 'TASK_NO_ITEMS' },
    );
    const request = {
      revision: 1,
      requestId: randomUUID(),
      collectionItemIds: [item.id],
      replayAcknowledged: true,
    };
    const started = await h.service.start(task.taskId, request);
    const replayed = (await h.settle(started.runId)).run;
    assert.equal(replayed.status, 'succeeded');
    assert.equal(replayed.collectionEvent?.replayAcknowledged, true);
    assert.equal(
      (await h.service.get(task.taskId)).task.collectionCursor,
      cursor,
    );
    assert.deepEqual(await h.service.start(task.taskId, request), started);
    await assert.rejects(
      h.service.start(task.taskId, { ...request, replayAcknowledged: false }),
      { code: 'INPUT_CONFLICT' },
    );
    await assert.rejects(
      h.service.start(task.taskId, {
        revision: 1,
        requestId: randomUUID(),
        replayAcknowledged: true,
      }),
      { code: 'TASK_TRIGGER_INVALID' },
    );
    const message = (await h.engine.store.listItems(source.id, 10, 0)).find(
      (x) => x.externalId === 'message',
    )!;
    await assert.rejects(
      h.service.start(task.taskId, {
        ...request,
        requestId: randomUUID(),
        collectionItemIds: [message.id],
      }),
      { code: 'TASK_NO_ITEMS' },
    );
    await assert.rejects(
      h.service.start(priority.taskId, {
        revision: 1,
        requestId: randomUUID(),
        collectionItemIds: [item.id],
      }),
      { code: 'TASK_NO_ITEMS' },
    );
    const replayPriority = await h.service.start(priority.taskId, {
      ...request,
      requestId: randomUUID(),
    });
    assert.equal(
      (await h.settle(replayPriority.runId)).run.status,
      'succeeded',
    );
    assert.equal(
      (await h.service.get(priority.taskId)).task.collectionCursor,
      priorityCursor,
    );
    assert.equal(await receipts(), receiptCount);
    const restricted = await h.service.save({
      name: 'Other scope',
      onCollection: { sourceIds: [other.id] },
      nodes: [node('read')],
    });
    await assert.rejects(
      h.service.start(restricted.taskId, {
        ...request,
        requestId: randomUUID(),
      }),
      { code: 'TASK_NO_ITEMS' },
    );
    const cutoff = await h.service.save({
      name: 'Later cutoff',
      onCollection: {
        sourceIds: [source.id],
        committedSince: '2099-01-01T00:00:00.000Z',
      },
      nodes: [node('read')],
    });
    await assert.rejects(
      h.service.start(cutoff.taskId, { ...request, requestId: randomUUID() }),
      { code: 'TASK_NO_ITEMS' },
    );
    const next = (await h.settle((await h.start(task.taskId)).runId)).run;
    assert.equal(
      next.collectionEvent!.changes[0]!.itemId,
      (await h.engine.store.listItems(source.id, 10, 0)).find(
        (x) => x.externalId === 'two',
      )!.id,
    );
  } finally {
    await h.close();
  }
});

test('task AI forwards explicit output budgets above 32K and long prompts while rejecting invalid guest options', async () => {
  let calls = 0;
  const h = await harness(async (request) => {
    calls++;
    assert.equal(request.maxTokens, 131072);
    assert.equal(request.messages[1]!.content.length, 220_000);
    assert.equal(request.responseFormat, 'json_object');
    assert.deepEqual(request.tools, []);
    return { content: '{"items":["verified"]}', model: 'fixture' };
  });
  try {
    const valid = await h.service.save({
      name: 'structured',
      nodes: [
        node(
          'review',
          `const text=await ctx.ai.run('x'.repeat(220000),{maxSteps:1,useTools:false,maxTokens:131072,responseFormat:'json_object'});return JSON.parse(text);`,
        ),
      ],
    });
    const run = await h.settle((await h.start(valid.taskId)).runId);
    assert.equal(run.run.status, 'succeeded');
    assert.deepEqual(run.run.steps[0]!.output, { items: ['verified'] });
    for (const options of [
      '{maxTokens:1.5}',
      '{maxTokens:0}',
      '{responseFormat:"xml"}',
    ]) {
      const invalid = await h.service.save({
        name: 'invalid options',
        nodes: [
          node('review', `return ctx.ai.run('work',${options} as never);`),
        ],
      });
      const failed = await h.settle((await h.start(invalid.taskId)).runId);
      assert.equal(failed.run.status, 'failed');
    }
    assert.equal(calls, 1);
  } finally {
    await h.close();
  }
});

test('task AI preserves long conversation context across an authorized tool call', async () => {
  let calls = 0;
  const h = await harness(async (request) => {
    calls++;
    assert.equal(request.messages[1]!.content.length, 510_000);
    if (calls === 1)
      return {
        content: '',
        model: 'fixture',
        toolCalls: [
          {
            id: 'read',
            type: 'function',
            function: { name: 'sources_list', arguments: '{}' },
          },
        ],
      };
    assert.equal(request.messages.at(-1)!.role, 'tool');
    return { content: 'completed', model: 'fixture' };
  });
  try {
    const invoke = h.tools.invoke.bind(h.tools);
    h.tools.invoke = async (name, input, ctx) =>
      name === 'sources_list' ? { items: [] } : invoke(name, input, ctx);
    const task = await h.service.save({
      name: 'large context',
      nodes: [
        {
          ...node(
            'review',
            "return ctx.ai.run('x'.repeat(510000),{maxSteps:2,maxTokens:65536});",
          ),
          tools: ['sources_list'],
        },
      ],
    });
    const run = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(run.run.status, 'succeeded');
    assert.equal(run.run.steps[0]!.output, 'completed');
    assert.equal(calls, 2);
  } finally {
    await h.close();
  }
});

test('task vision resolves ordered managed images on the host, selects a profile and never saves bytes in run evidence', async () => {
  const reads: string[] = [];
  const ids = ['a'.repeat(64), 'b'.repeat(64)];
  const bytes = Buffer.from('private-fixture-image');
  let calls = 0;
  const h = await harness(
    async (request) => {
      calls++;
      assert.equal(request.model, 'vision-fixture');
      assert.equal(request.messages[1]?.content, 'Read images in order');
      assert.deepEqual(
        request.messages[1]?.images,
        ids.map(() => ({
          data: bytes.toString('base64'),
          mimeType: 'image/png',
        })),
      );
      return { content: '{"complete":false}', model: request.model };
    },
    {
      assets: {
        get: async (id: string) => {
          reads.push(id);
          return {
            asset: {
              assetId: id,
              contentType: 'image/png',
              bytes: bytes.length,
              sha256: id,
            },
            body: bytes,
          };
        },
      } as unknown as PlatformServices['assets'],
    },
  );
  try {
    const profile = await h.settings.manage({
      action: 'save',
      name: 'Vision',
      endpoint: 'https://vision.example/v1',
      model: 'vision-fixture',
    });
    const profileId = profile.savedProfileId;
    const task = await h.service.save({
      name: 'image review',
      nodes: [
        {
          ...node(
            'review',
            `return JSON.parse(await ctx.ai.run('Read images in order',{useTools:false,maxSteps:1,imageAssetIds:${JSON.stringify(ids)},modelProfileId:${JSON.stringify(profileId)}}));`,
          ),
          tools: ['assets_get'],
        },
      ],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'succeeded');
    assert.deepEqual(result.run.steps[0]!.output, { complete: false });
    assert.deepEqual(reads, ids);
    assert.equal(
      JSON.stringify(result).includes(bytes.toString('base64')),
      false,
    );
    assert.equal((await h.settings.getPrivate()).model, 'fixture');
    assert.equal(calls, 1);
    const denied = await h.service.save({
      name: 'no image grant',
      nodes: [
        node(
          'review',
          `return ctx.ai.run('work',{imageAssetIds:${JSON.stringify(ids)}});`,
        ),
      ],
    });
    assert.equal(
      (await h.settle((await h.start(denied.taskId)).runId)).run.status,
      'failed',
    );
    assert.equal(calls, 1);
    assert.deepEqual(reads, ids);
  } finally {
    await h.close();
  }
});

test('task vision follows the current everyday model without a separate profile pin', async () => {
  const requested: string[] = [];
  const assetId = 'a'.repeat(64);
  const body = Buffer.from('fixture-image');
  const h = await harness(
    async (request) => {
      requested.push(request.model);
      assert.equal(request.messages[1]!.images?.length, 1);
      return { model: request.model, content: 'recognized' };
    },
    {
      assets: {
        get: async () => ({
          asset: {
            assetId,
            contentType: 'image/png',
            bytes: body.length,
            sha256: assetId,
          },
          body,
        }),
      } as unknown as PlatformServices['assets'],
    },
  );
  try {
    const saved = await h.service.save({
      name: 'selected model images',
      nodes: [
        {
          ...node(
            'read',
            `return ctx.ai.run('Read image',{maxSteps:1,useTools:false,modelPurpose:'general',modelUsage:'image_evidence',imageAssetIds:['${assetId}']});`,
          ),
          tools: ['assets_get'],
        },
      ],
    });
    assert.equal(
      (await h.settle((await h.start(saved.taskId)).runId)).run.status,
      'succeeded',
    );
    await h.settings.update({ model: 'new-everyday-fixture' });
    assert.equal(
      (await h.settle((await h.start(saved.taskId)).runId)).run.status,
      'succeeded',
    );
    assert.deepEqual(requested, ['fixture', 'new-everyday-fixture']);
  } finally {
    await h.close();
  }
});

test('task vision rejects excessive, remote, non-image and oversized inputs before invoking a model', async () => {
  let calls = 0;
  let body = Buffer.from('fixture');
  let contentType = 'text/plain';
  const h = await harness(
    async () => {
      calls++;
      return { content: 'unexpected', model: 'fixture' };
    },
    {
      assets: {
        get: async (id: string) => ({
          asset: { assetId: id, contentType, bytes: body.length, sha256: id },
          body,
        }),
      } as unknown as PlatformServices['assets'],
    },
  );
  try {
    for (const imageAssetIds of [
      ['https://example.org/image.png'],
      Array(17).fill('a'.repeat(64)),
      ['a'.repeat(64)],
    ]) {
      const task = await h.service.save({
        name: 'invalid image input',
        nodes: [
          {
            ...node(
              'review',
              `return ctx.ai.run('work',{imageAssetIds:${JSON.stringify(imageAssetIds)}});`,
            ),
            tools: ['assets_get'],
          },
        ],
      });
      assert.equal(
        (await h.settle((await h.start(task.taskId)).runId)).run.status,
        'failed',
      );
    }
    contentType = 'image/png';
    body = Buffer.alloc(16 * 1024 * 1024 + 1);
    const big = await h.service.save({
      name: 'image bytes limit',
      nodes: [
        {
          ...node(
            'review',
            `return ctx.ai.run('work',{imageAssetIds:['${'b'.repeat(64)}']});`,
          ),
          tools: ['assets_get'],
        },
      ],
    });
    assert.equal(
      (await h.settle((await h.start(big.taskId)).runId)).run.status,
      'failed',
    );
    assert.equal(calls, 0);
  } finally {
    await h.close();
  }
});

test('a model output limit stops the workflow even when the returned prefix looks like valid JSON', async () => {
  const h = await harness(async () => ({
    content: '{"ready":true}',
    model: 'fixture',
    finishReason: 'length',
  }));
  try {
    const task = await h.service.save({
      name: 'incomplete model output',
      nodes: [
        node('read', "return ctx.ai.run('Review',{useTools:false});"),
        node(
          'publish',
          "return ctx.data.put('published','one',{title:'should not publish',value:ctx.steps.read});",
          ['read'],
        ),
      ],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'failed');
    assert.equal(result.run.errorCode, 'TASK_AI_LIMIT');
    assert.match(result.run.steps[0]!.errorMessage!, /模型输出达到上限/);
    assert.equal(result.run.steps[1]!.status, 'skipped');
    assert.equal(
      (await h.service.dataList({ taskId: task.taskId })).items.length,
      0,
    );
  } finally {
    await h.close();
  }
});

test('recent-window intake persists its fair turn across restarts and never drops or repeats the old backlog', async () => {
  const h = await harness();
  try {
    const create = (name: string) =>
      h.engine.saveSource({
        name,
        type: 'custom',
        url: 'https://example.org/' + name,
        code: 'export default async()=>[];',
        enabled: false,
      });
    const old = await create('old'),
      fresh = await create('new-channel');
    const subscriptions = createCollectionStore(h.db);
    const task = await h.service.save({
      name: 'Fresh and historical intake',
      onCollection: { recentWindowSeconds: 3600, batchSize: 1 },
      nodes: [node('read', 'return ctx.event;')],
    });
    for (const source of [old, fresh]) {
      const r = await subscriptions.startRun(source);
      await subscriptions.complete(
        r.id,
        source.id,
        Array.from({ length: source.id === old.id ? 1 : 4 }, (_, i) => ({
          externalId: String(i),
          title: source.name + ' ' + i,
        })),
        [],
      );
    }
    await h.db.query(
      "UPDATE collection_changes SET created_at=clock_timestamp()-interval '2 days' WHERE source_id=$1",
      [old.id],
    );
    const freshIds = new Map(
      (
        await h.db.query(
          'SELECT id,title FROM collected_items WHERE source_id=$1',
          [fresh.id],
        )
      ).rows.map((row) => [String(row.title), String(row.id)]),
    );
    const initial = (await h.service.get(task.taskId)).task.collectionCursor;
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      if (i === 3) {
        const reloaded = createTaskStore(h.db);
        const next = await reloaded.collectionEvent(
          (await h.service.get(task.taskId)).task,
        );
        assert.equal(next!.changes[0]!.sourceId, old.id);
      }
      const result = await h.settle((await h.start(task.taskId)).runId);
      const event = result.run.collectionEvent!;
      assert.equal(result.run.status, 'succeeded');
      assert.equal(event.changes[0]!.sourceId, i === 3 ? old.id : fresh.id);
      if (i !== 3)
        assert.equal(
          event.changes[0]!.itemId,
          freshIds.get(fresh.name + ' ' + (i < 3 ? 3 - i : 0)),
          'the latest pending commit is served before earlier commits in the recent window',
        );
      assert.equal(Boolean(event.priority), i !== 3);
      assert.ok(!seen.has(event.changes[0]!.itemId));
      seen.add(event.changes[0]!.itemId);
      if (i < 3)
        assert.equal(
          (await h.service.get(task.taskId)).task.collectionCursor,
          initial,
        );
    }
    assert.equal(seen.size, 5);
    assert.equal(
      (await h.service.get(task.taskId)).collectionBacklog!.count,
      0,
    );
    await assert.rejects(h.start(task.taskId), { code: 'TASK_NO_ITEMS' });
    const current = (await h.service.get(task.taskId)).task;
    const saved = await h.service.save(
      { ...current.definition, onCollection: { batchSize: 1 } },
      task.taskId,
      current.revision,
    );
    assert.equal(
      (await h.service.get(task.taskId)).task.collectionCursor,
      current.collectionCursor,
    );
    await assert.rejects(h.start(task.taskId, saved.revision), {
      code: 'TASK_NO_ITEMS',
    });
    await assert.rejects(
      h.service.save({
        name: 'conflicting priorities',
        onCollection: {
          recentWindowSeconds: 3600,
          prioritySourceIds: [old.id],
        },
        nodes: [node('read')],
      }),
    );
    const grouped = await h.service.save({
      name: 'Latest batch delivered chronologically',
      onCollection: { recentWindowSeconds: 3600, batchSize: 2 },
      nodes: [node('read', 'return ctx.event;')],
    });
    const nextRun = await subscriptions.startRun(fresh);
    await subscriptions.complete(
      nextRun.id,
      fresh.id,
      [4, 5, 6].map((i) => ({
        externalId: String(i),
        title: fresh.name + ' ' + i,
      })),
      [],
    );
    const update = await subscriptions.startRun(old);
    await subscriptions.complete(
      update.id,
      old.id,
      [
        {
          externalId: '0',
          title: 'A newer update must not crowd out new items',
        },
      ],
      [],
    );
    const groupedRun = await h.settle((await h.start(grouped.taskId)).runId);
    assert.ok(
      groupedRun.run.collectionEvent!.changes.every((change) => change.isNew),
      'new arrivals take precedence over more recent updates inside the priority window',
    );
    const sequence = groupedRun.run.collectionEvent!.changes.map((change) =>
      BigInt(change.sequence),
    );
    const latest = await h.db.query(
      'SELECT sequence FROM collection_changes WHERE source_id=$1 ORDER BY sequence DESC LIMIT 2',
      [fresh.id],
    );
    assert.deepEqual(
      sequence,
      latest.rows.map((row) => BigInt(String(row.sequence))).reverse(),
      'choose the newest batch but deliver its changes in ascending commit order',
    );
  } finally {
    await h.close();
  }
});

test('a missing per-call model profile retains an actionable failure code and prevents publication', async () => {
  let calls = 0;
  const h = await harness(async () => {
    calls++;
    return { content: '{}', model: 'fixture' };
  });
  try {
    const task = await h.service.save({
      name: 'missing model profile',
      nodes: [
        node(
          'analyze',
          `return ctx.ai.run('Review',{useTools:false,modelProfileId:'${randomUUID()}'});`,
        ),
        node(
          'publish',
          "return ctx.data.put('published','one',{title:'blocked',value:ctx.steps.analyze});",
          ['analyze'],
        ),
      ],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    assert.equal(result.run.status, 'failed');
    assert.equal(result.run.errorCode, 'LLM_PROFILE_NOT_FOUND');
    assert.equal(result.run.steps[1]!.status, 'skipped');
    assert.equal(calls, 0);
  } finally {
    await h.close();
  }
});

test('expanding collection sources, kinds and newness preserves a failed backlog and consumes retained newly covered events', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Existing input',
      type: 'custom',
      url: 'https://existing.example',
      code: 'export default async () => [];',
      enabled: false,
    });
    const other = await h.engine.saveSource({
      name: 'Additional input',
      type: 'custom',
      url: 'https://additional.example',
      code: 'export default async () => [];',
      enabled: false,
    });
    const collection = createCollectionStore(h.db);
    const saved = await h.service.save({
      name: 'Expand input',
      onCollection: {
        sourceIds: [source.id],
        contentKinds: ['document'],
        onlyNew: true,
      },
      nodes: [
        node(
          'process',
          "return ctx.fail('TASK_SAMPLE_FAILED','Retry this batch');",
        ),
      ],
    });
    const commit = async (
      s: typeof source,
      title: string,
      contentKind: 'document' | 'message',
    ) => {
      const run = await collection.startRun(s);
      await collection.complete(
        run.id,
        s.id,
        [{ externalId: 'one', title, contentKind }],
        [],
      );
    };
    await commit(source, 'Initial document', 'document');
    await h.settle((await h.start(saved.taskId, saved.revision)).runId);
    const before = await h.service.get(saved.taskId);
    await commit(source, 'Updated document', 'document');
    await commit(other, 'Additional message', 'message');
    const expanded = await h.service.save(
      {
        ...before.task.definition,
        onCollection: {
          sourceIds: [],
          contentKinds: ['document', 'message'],
          onlyNew: false,
        },
        nodes: [node('process', 'return ctx.event;')],
      },
      saved.taskId,
      before.task.revision,
    );
    assert.equal(expanded.task.collectionCursor, before.task.collectionCursor);
    assert.equal(
      (await h.service.get(saved.taskId)).collectionBacklog?.count,
      2,
    );
    const finished = await h.settle(
      (await h.start(saved.taskId, expanded.revision)).runId,
    );
    assert.equal(finished.run.status, 'succeeded');
    assert.deepEqual(
      finished.run.collectionEvent!.changes.map((c) => c.contentKind),
      ['document', 'message'],
    );
    assert.equal(
      (await h.service.get(saved.taskId)).collectionBacklog?.count,
      0,
    );
  } finally {
    await h.close();
  }
});

test('collection scope expansion waits for the old running batch before preserving its cursor', async () => {
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await harness(async () => {
    started();
    await gate;
    return { content: 'done', model: 'fixture' };
  });
  try {
    const saved = await h.service.save({
      name: 'Running scope',
      onCollection: { sourceIds: [], contentKinds: ['document'] },
      nodes: [node('process', "return ctx.ai.run('test');")],
    });
    const running = await h.service.start(saved.taskId, {
      revision: saved.revision,
      requestId: randomUUID(),
      input: {},
    });
    await ready;
    const expanded = {
      ...saved.task.definition,
      onCollection: { sourceIds: [], contentKinds: ['document', 'message'] },
    };
    await assert.rejects(
      h.service.save(expanded, saved.taskId, saved.revision),
      { code: 'TASK_BUSY' },
    );
    release();
    await h.settle(running.runId);
    const updated = await h.service.save(
      expanded,
      saved.taskId,
      saved.revision,
    );
    assert.equal(updated.task.collectionCursor, saved.task.collectionCursor);
  } finally {
    release();
    await h.close();
  }
});

test('a saved historical collection checkpoint restores retained work and rejects another task or a non-collection run', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Replay checkpoint',
      type: 'custom',
      url: 'https://checkpoint.example',
      code: 'export default async()=>[];',
      enabled: false,
    });
    const collection = createCollectionStore(h.db);
    const saved = await h.service.save({
      name: 'Checkpoint consumer',
      onCollection: { sourceIds: [source.id] },
      nodes: [node('process', 'return ctx.event;')],
    });
    const run = await collection.startRun(source);
    await collection.complete(
      run.id,
      source.id,
      [{ externalId: 'one', title: 'Retained item' }],
      [],
    );
    const checkpoint = await h.settle(
      (await h.start(saved.taskId, saved.revision)).runId,
    );
    const after = await h.service.get(saved.taskId);
    const restored = await h.service.save(
      after.task.definition,
      saved.taskId,
      after.task.revision,
      checkpoint.run.id,
    );
    assert.equal(
      restored.task.collectionCursor,
      checkpoint.run.collectionEvent!.after,
    );
    assert.equal(
      (await h.service.get(saved.taskId)).collectionBacklog?.count,
      1,
    );
    const replay = await h.settle(
      (await h.start(saved.taskId, restored.revision)).runId,
    );
    assert.equal(
      replay.run.collectionEvent!.changes[0].itemId,
      checkpoint.run.collectionEvent!.changes[0].itemId,
    );
    const peer = await h.service.save({
      name: 'Different task',
      onCollection: { sourceIds: [source.id] },
      nodes: [node('process')],
    });
    await assert.rejects(
      h.service.save(
        peer.task.definition,
        peer.taskId,
        peer.revision,
        checkpoint.run.id,
      ),
      { code: 'TASK_TRIGGER_INVALID' },
    );
    const manual = await h.settle(
      (
        await h.service.start(saved.taskId, {
          revision: restored.revision,
          requestId: randomUUID(),
          input: {},
        })
      ).runId,
    );
    await assert.rejects(
      h.service.save(
        restored.task.definition,
        saved.taskId,
        restored.revision,
        manual.run.id,
      ),
      { code: 'TASK_TRIGGER_INVALID' },
    );
  } finally {
    await h.close();
  }
});

test('declared business handoffs persist through tools without granting access or executing writes', async () => {
  const h = await harness();
  try {
    for (const id of ['handoff_input', 'handoff_output'])
      await h.tables.save({
        id,
        title: id,
        schema: {
          type: 'object',
          properties: { title: { type: 'string' } },
          required: ['title'],
        },
      });
    const definition = {
      name: 'Independent report',
      enabled: false,
      dataFlow: {
        inputs: ['handoff_input'],
        outputs: ['handoff_output'],
        inputDescription: 'Reads committed observations',
        outputDescription: 'Stores a report for another independent workflow',
      },
      nodes: [
        {
          ...node('report', 'return {ready:true};'),
          tools: ['table_rows_get', 'table_rows_put'],
          tables: [
            { id: 'handoff_input', access: 'read' },
            { id: 'handoff_output', access: 'write' },
          ],
        },
      ],
    };
    const saved = (await h.tools.invoke('tasks_save', { definition })) as {
      taskId: string;
      revision: number;
    };
    const before = (await h.service.get(saved.taskId)).task;
    assert.deepEqual(before.definition.dataFlow, definition.dataFlow);
    const summary = (await h.service.list()).find(
      (t) => t.id === saved.taskId,
    )!;
    assert.deepEqual(summary.dataFlow, definition.dataFlow);
    assert.equal(summary.enabled, false);
    assert.equal(summary.lastAutomaticRun, null);
    assert.equal(
      (await h.settle((await h.start(saved.taskId)).runId)).run.status,
      'succeeded',
    );
    assert.equal(
      (await h.tables.rows({ tableId: 'handoff_output' })).items.length,
      0,
    );
    const invalid = await h.service.validate({
      ...definition,
      dataFlow: { ...definition.dataFlow, outputs: ['handoff_input'] },
    });
    assert.equal(invalid.valid, false);
    if (!invalid.valid) assert.equal(invalid.errorCode, 'TASK_RESOURCE_DENIED');
    const invalidInput = await h.service.validate({
      ...definition,
      dataFlow: { ...definition.dataFlow, inputs: ['ungranted_table'] },
    });
    assert.equal(invalidInput.valid, false);
    const readOnly = await h.service.validate({
      ...definition,
      nodes: definition.nodes.map((n) => ({
        ...n,
        tables: n.tables.map((t) => ({ ...t, access: 'read' })),
      })),
    });
    assert.equal(readOnly.valid, false);
    const next = await h.service.save(
      {
        ...before.definition,
        dataFlow: {
          ...definition.dataFlow,
          outputDescription: 'A clarified destination',
        },
      },
      saved.taskId,
      before.revision,
    );
    assert.equal(next.task.collectionCursor, before.collectionCursor);
    assert.equal(next.task.definition.enabled, false);
  } finally {
    await h.close();
  }
});

test('a later successful manual check does not replace the failed automatic run evidence', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Scheduled report',
      enabled: true,
      input: { fail: true },
      nodes: [
        node(
          'report',
          "if((ctx.input as {fail:boolean}).fail) await ctx.fail('TASK_REPORT_UNAVAILABLE','报告暂不可生成'); return {checked:true};",
        ),
      ],
    });
    const automatic = await h.service.start(
      saved.taskId,
      { revision: 1, requestId: randomUUID() },
      'schedule',
    );
    assert.equal((await h.settle(automatic.runId)).run.status, 'failed');
    const manual = await h.start(saved.taskId, 1, { fail: false });
    assert.equal((await h.settle(manual.runId)).run.status, 'succeeded');
    const summary = (await h.service.list()).find(
      (t) => t.id === saved.taskId,
    )!;
    assert.equal(summary.lastRun?.id, manual.runId);
    assert.equal(summary.lastRun?.trigger, 'manual');
    assert.equal(summary.lastAutomaticRun?.id, automatic.runId);
    assert.equal(
      summary.lastAutomaticRun?.errorCode,
      'TASK_REPORT_UNAVAILABLE',
    );
  } finally {
    await h.close();
  }
});

test('dataset handoffs validate their producer and protect retained data until consumers detach', async () => {
  const h = await harness();
  try {
    const producer = await h.service.save({
      name: 'Reusable findings',
      datasets: [{ name: 'findings', title: 'Verified findings' }],
      nodes: [
        node(
          'save',
          "return ctx.data.put('findings','one',{title:'One',value:{title:'Finding'}});",
        ),
      ],
    });
    await h.settle((await h.start(producer.taskId)).runId);
    const definition = {
      name: 'Finding reviewer',
      dataFlow: {
        inputs: [],
        outputs: [],
        datasetInputs: [
          {
            taskId: producer.taskId,
            dataset: 'findings',
            title: 'Verified findings',
          },
        ],
      },
      nodes: [
        {
          ...node(
            'review',
            `return ctx.tools.call('task_data_list',{taskId:'${producer.taskId}',dataset:'findings'});`,
          ),
          tools: ['task_data_list'],
        },
      ],
    };
    const consumer = await h.service.save(definition);
    const run = await h.settle((await h.start(consumer.taskId)).runId);
    assert.equal(run.run.status, 'succeeded');
    assert.match(JSON.stringify(run.run.steps[0].output), /Finding/);
    await assert.rejects(h.service.delete(producer.taskId, producer.revision), {
      code: 'TASK_WORKFLOW_IN_USE',
    });
    assert.equal(
      (await h.service.dataList({ taskId: producer.taskId })).items.length,
      1,
    );
    const invalid = await h.service.validate({
      ...definition,
      dataFlow: {
        ...definition.dataFlow,
        datasetInputs: [{ taskId: producer.taskId, dataset: 'missing' }],
      },
    });
    assert.equal(invalid.valid, false);
    const noGrant = await h.service.validate({
      ...definition,
      nodes: [node('review')],
    });
    assert.equal(noGrant.valid, false);
    await h.service.save(
      { ...consumer.task.definition, dataFlow: { inputs: [], outputs: [] } },
      consumer.taskId,
      consumer.revision,
    );
    await h.service.delete(producer.taskId, producer.revision);
    await assert.rejects(h.service.get(producer.taskId), {
      code: 'TASK_NOT_FOUND',
    });
  } finally {
    await h.close();
  }
});

test('calendar metadata edits and manual runs preserve the next occurrence while ticks claim one missed slot', async () => {
  const h = await harness();
  try {
    const onSchedule = {
      frequency: 'daily' as const,
      time: '08:00',
      timeZone: 'Asia/Shanghai',
    };
    let saved = await h.service.save({
      name: 'Daily observations',
      enabled: true,
      onSchedule,
      input: { label: 'configured' },
      nodes: [
        node('report', 'return {event:ctx.scheduleEvent,input:ctx.input};'),
      ],
    });
    const upcoming = saved.task.nextRunAt;
    assert.ok(Date.parse(upcoming) > Date.now());
    assert.deepEqual((await h.service.list())[0].onSchedule, onSchedule);
    saved = await h.service.save(
      { ...saved.task.definition, description: 'Clarified report purpose' },
      saved.taskId,
      saved.revision,
    );
    assert.equal(saved.task.nextRunAt, upcoming);
    const manual = await h.settle(
      (await h.start(saved.taskId, saved.revision)).runId,
    );
    assert.deepEqual(manual.run.steps[0].output, {
      event: null,
      input: { label: 'configured' },
    });
    assert.equal((await h.service.get(saved.taskId)).task.nextRunAt, upcoming);
    await assert.rejects(
      h.service.start(
        saved.taskId,
        { revision: saved.revision, requestId: randomUUID() },
        'schedule',
      ),
      { code: 'TASK_TRIGGER_INVALID' },
    );
    const due = '2020-01-01T00:00:00.000Z';
    await h.db.query('UPDATE processing_tasks SET next_run_at=$2 WHERE id=$1', [
      saved.taskId,
      due,
    ]);
    await Promise.all([h.service.tick(), h.service.tick()]);
    const automatic = (await h.service.get(saved.taskId)).runs.find(
      (r) => r.trigger === 'schedule',
    )!;
    assert.ok(automatic);
    const completed = await h.settle(automatic.id);
    assert.equal(completed.run.status, 'succeeded');
    const event = completed.run.scheduleEvent!;
    assert.equal(event.timeZone, 'Asia/Shanghai');
    assert.ok(
      Date.parse(event.scheduledAt) <= Date.parse(completed.run.startedAt),
    );
    assert.ok(
      Date.parse(event.scheduledAt) >
        Date.parse(completed.run.startedAt) - 26 * 3600000,
    );
    assert.deepEqual(completed.run.steps[0].output, {
      event,
      input: { label: 'configured' },
    });
    const next = (await h.service.get(saved.taskId)).task.nextRunAt;
    assert.ok(Date.parse(next) > Date.now());
    await h.service.recover();
    await h.service.tick();
    assert.equal(
      (await h.service.get(saved.taskId)).runs.filter(
        (r) => r.trigger === 'schedule',
      ).length,
      1,
    );
    await assert.rejects(
      h.store.insertRun(
        {
          ...completed.run,
          id: randomUUID(),
          requestId: randomUUID(),
          status: 'running',
        },
        { dueAt: due, nextAt: next },
      ),
      { code: 'TASK_BUSY' },
    );
    const incompatible = await h.service.validate({
      ...saved.task.definition,
      onTable: { tableId: 'observations' },
    });
    assert.equal(incompatible.valid, false);
  } finally {
    await h.close();
  }
});

test('calendar claiming rolls back if run insertion fails, and an interrupted claimed run is not replayed', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Weekly report',
      enabled: true,
      onSchedule: {
        frequency: 'weekly',
        weekday: 1,
        time: '10:00',
        timeZone: 'Asia/Shanghai',
      },
      nodes: [node('report', 'return ctx.scheduleEvent;')],
    });
    const checked = await h.settle((await h.start(saved.taskId)).runId);
    const due = '2020-01-01T00:00:00.000Z',
      next = saved.task.nextRunAt;
    await h.db.query('UPDATE processing_tasks SET next_run_at=$2 WHERE id=$1', [
      saved.taskId,
      due,
    ]);
    await assert.rejects(
      h.store.insertRun(
        { ...checked.run, id: randomUUID(), status: 'running' },
        { dueAt: due, nextAt: next },
      ),
    );
    assert.equal((await h.service.get(saved.taskId)).task.nextRunAt, due);
    const interrupted = {
      ...checked.run,
      id: randomUUID(),
      requestId: randomUUID(),
      trigger: 'schedule' as const,
      status: 'running' as const,
      finishedAt: null,
      scheduleEvent: { scheduledAt: due, timeZone: 'Asia/Shanghai' },
    };
    await h.store.insertRun(interrupted, { dueAt: due, nextAt: next });
    await h.service.recover();
    assert.equal(
      (await h.service.getRun(interrupted.id)).run.status,
      'interrupted',
    );
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, 2);
    assert.equal((await h.service.get(saved.taskId)).task.nextRunAt, next);
  } finally {
    await h.close();
  }
});

test('due calendar work is not starved by the scan limit and idle event subscriptions', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'empty_calendar_queue',
      title: 'Empty queue',
      schema: { type: 'object', properties: { title: { type: 'string' } } },
    });
    for (let i = 0; i < 21; i++) {
      const t = await h.service.save({
        name: 'Idle subscriber ' + i,
        enabled: true,
        onTable: { tableId: 'empty_calendar_queue' },
        nodes: [node('read')],
      });
      await h.db.query(
        "UPDATE processing_tasks SET next_run_at='2000-01-01' WHERE id=$1",
        [t.taskId],
      );
    }
    const t = await h.service.save({
      name: 'Due calendar report',
      enabled: true,
      onSchedule: { frequency: 'daily', time: '08:00', timeZone: 'UTC' },
      nodes: [node('report', 'return ctx.scheduleEvent;')],
    });
    await h.db.query('UPDATE processing_tasks SET next_run_at=$2 WHERE id=$1', [
      t.taskId,
      new Date(Date.now() - 1000).toISOString(),
    ]);
    await h.service.tick();
    const history = (await h.service.get(t.taskId)).runs;
    assert.equal(history.length, 1);
    assert.equal((await h.settle(history[0].id)).run.status, 'succeeded');
  } finally {
    await h.close();
  }
});

test('concurrent workflow admission reserves capacity before asynchronous preparation', async () => {
  let releaseModel!: () => void;
  const modelGate = new Promise<void>((resolve) => {
    releaseModel = resolve;
  });
  const h = await harness(async () => {
    await modelGate;
    return { content: 'done', model: 'fixture' };
  });
  let releasePreparation!: () => void;
  const preparationGate = new Promise<void>((resolve) => {
    releasePreparation = resolve;
  });
  let ready!: () => void;
  const fourPreparing = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const originalGet = h.store.get;
  try {
    // Rejected preparation must release its reservation without allocating a run.
    for (let i = 0; i < 5; i++)
      await assert.rejects(h.start(randomUUID()), { code: 'TASK_NOT_FOUND' });
    const tasks = [];
    for (let i = 0; i < 5; i++)
      tasks.push(
        await h.service.save({
          name: 'Concurrent ' + i,
          nodes: [node('work', "return ctx.ai.run('bounded work');")],
        }),
      );
    let preparing = 0;
    h.store.get = async (id) => {
      if (++preparing === 4) ready();
      await preparationGate;
      return originalGet(id);
    };
    const requests = tasks.map(() => ({
      revision: 1,
      requestId: randomUUID(),
    }));
    const starts = Promise.allSettled(
      tasks.map((t, i) => h.service.start(t.taskId, requests[i])),
    );
    await fourPreparing;
    releasePreparation();
    const outcomes = await starts;
    const accepted = outcomes.filter((r) => r.status === 'fulfilled');
    const rejected = outcomes.filter((r) => r.status === 'rejected');
    assert.equal(accepted.length, 4);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'TASK_CAPACITY');
    assert.equal(
      (await h.db.query('SELECT id FROM processing_runs')).rows.length,
      4,
    );
    // A confirmed request can still be read idempotently while every slot is occupied.
    const index = outcomes.findIndex((r) => r.status === 'fulfilled');
    assert.deepEqual(
      await h.service.start(tasks[index].taskId, requests[index]),
      accepted[0].value,
    );
    releaseModel();
    for (const result of accepted) await h.settle(result.value.runId);
    const waiting = outcomes.findIndex((r) => r.status === 'rejected');
    await h.settle(
      (await h.service.start(tasks[waiting].taskId, requests[waiting])).runId,
    );
  } finally {
    releasePreparation();
    releaseModel();
    h.store.get = originalGet;
    await h.close();
  }
});

test('an edit in progress cannot consume a due automatic retry', async () => {
  const h = await harness();
  const originalSave = h.store.save;
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let saving: Promise<unknown> | undefined;
  try {
    const task = await h.service.save({
      name: 'Retry through edit',
      enabled: true,
      nodes: [node('work', "throw new Error('fixture fault');")],
    });
    await h.service.tick();
    const failed = (await h.service.get(task.taskId)).runs[0];
    assert.equal((await h.settle(failed.id)).run.status, 'failed');
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    h.store.save = async (...args) => {
      entered();
      await gate;
      return originalSave(...args);
    };
    saving = h.service.save(
      { ...task.task.definition, nodes: [node('work', "return 'recovered';")] },
      task.taskId,
      task.revision,
    );
    void saving.catch(() => {});
    await ready;
    await h.service.tick();
    assert.ok(
      (await h.service.getRun(failed.id)).run.retryAt,
      'a temporary edit lock must retain the pending retry',
    );
    release();
    await saving;
    await h.service.tick();
    const history = (await h.service.get(task.taskId)).runs;
    assert.equal(history.length, 2);
    assert.equal((await h.settle(history[0].id)).run.status, 'succeeded');
  } finally {
    release();
    await Promise.allSettled([saving]);
    h.store.save = originalSave;
    await h.close();
  }
});

for (const gated of [false, true])
  test(`idle table subscriptions yield bounded scans to later table and interval work${gated ? ' while configuration is gated' : ''}`, async () => {
    const h = await harness(
      undefined,
      {},
      gated
        ? async (task) => !task.definition.name.startsWith('Idle ')
        : undefined,
    );
    try {
      for (const id of ['idle_scan_inputs', 'ready_scan_inputs'])
        await h.tables.save({ id, title: id, schema: { type: 'object' } });
      for (let i = 0; i < 21; i++) {
        const idle = await h.service.save({
          name: 'Idle ' + i,
          enabled: true,
          onTable: { tableId: 'idle_scan_inputs' },
          nodes: [node('read')],
        });
        await h.db.query(
          "UPDATE processing_tasks SET next_run_at='2000-01-01' WHERE id=$1",
          [idle.taskId],
        );
      }
      const table = await h.service.save({
        name: 'Ready table',
        enabled: true,
        onTable: { tableId: 'ready_scan_inputs' },
        nodes: [node('read', 'return ctx.tableEvent;')],
      });
      const interval = await h.service.save({
        name: 'Ready interval',
        enabled: true,
        nodes: [node('work')],
      });
      await h.tables.putRow('ready_scan_inputs', 'ready', { value: 1 });
      await h.service.tick();
      assert.equal((await h.service.get(table.taskId)).runs.length, 0);
      await h.service.tick();
      for (const task of [table, interval]) {
        const history = (await h.service.get(task.taskId)).runs;
        assert.equal(history.length, 1, task.task.definition.name);
        assert.equal((await h.settle(history[0].id)).run.status, 'succeeded');
      }
    } finally {
      await h.close();
    }
  });

test('dynamic workflow calls route independently and owner task/step overrides supersede authored needs', async () => {
  const models: string[] = [];
  const h = await harness(async (request) => {
    models.push(request.model);
    return { content: request.model, model: request.model };
  });
  try {
    const advanced = (
      await h.settings.manage({
        action: 'copy',
        id: (await h.settings.get()).activeProfileId,
        model: 'advanced-fixture',
      })
    ).savedProfileId!;
    const task = await h.service.save({
      name: 'mixed extensible workload',
      nodes: [
        node(
          'mixed',
          `
        const simple = await ctx.ai.run('Extract a field', { useTools: false, modelPurpose: 'general', modelUsage: 'new.extraction' });
        const synthesis = await ctx.ai.run('Analyze conflicting evidence', { useTools: false, modelPurpose: 'advanced', modelUsage: 'new.synthesis' });
        return { simple, synthesis };
      `,
        ),
      ],
    });
    const route = (rules: Array<{ usage: string; selection: string }>) =>
      h.settings.manage({
        action: 'routing',
        routing: { advancedProfileId: advanced, rules },
      });
    await route([]);
    assert.equal(
      (await h.settle((await h.start(task.taskId)).runId)).run.status,
      'succeeded',
    );
    assert.deepEqual(models.splice(0), ['fixture', 'advanced-fixture']);
    await route([{ usage: 'new.extraction', selection: 'advanced' }]);
    await h.settle((await h.start(task.taskId)).runId);
    assert.deepEqual(models.splice(0), [
      'advanced-fixture',
      'advanced-fixture',
    ]);
    await route([
      { usage: `task:${task.taskId}`, selection: 'general' },
      { usage: 'new.extraction', selection: 'advanced' },
    ]);
    await h.settle((await h.start(task.taskId)).runId);
    assert.deepEqual(models.splice(0), ['fixture', 'fixture']);
    await route([
      { usage: `task:${task.taskId}:node:mixed`, selection: 'advanced' },
      { usage: `task:${task.taskId}`, selection: 'general' },
    ]);
    await h.settle((await h.start(task.taskId)).runId);
    assert.deepEqual(models.splice(0), [
      'advanced-fixture',
      'advanced-fixture',
    ]);
  } finally {
    await h.close();
  }
});

test('platform workflow scope round-trips without turning unassigned workflows into shared capabilities', async () => {
  const h = await harness();
  try {
    const shared = await h.service.save({
      name: 'Shared processing',
      scope: 'platform',
      nodes: [node('work')],
    });
    const other = await h.service.save({
      name: 'Platform-looking name',
      nodes: [node('work')],
    });
    assert.equal(
      (await h.service.get(shared.taskId)).task.definition.scope,
      'platform',
    );
    const listed = await h.service.list();
    assert.equal(listed.find((t) => t.id === shared.taskId)?.scope, 'platform');
    assert.equal(listed.find((t) => t.id === other.taskId)?.scope, undefined);
  } finally {
    await h.close();
  }
});

test('table automation continues after failure, retries only the chosen run, and stops only when disabled', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'delivery_inputs',
      title: 'Delivery inputs',
      schema: { type: 'object' },
    });
    let task = await h.service.save({
      name: 'Independent deliveries',
      enabled: true,
      onTable: { tableId: 'delivery_inputs', batchSize: 1 },
      nodes: [
        node(
          'deliver',
          "if(ctx.tableEvent?.changes[0].key === 'bad') return ctx.fail('TASK_SAMPLE_FAILED','This input failed'); return ctx.tableEvent;",
        ),
      ],
    });
    await h.tables.putRow('delivery_inputs', 'bad', { value: 1 });
    await h.tables.putRow('delivery_inputs', 'good', { value: 2 });
    await h.service.tick();
    const first = (await h.service.get(task.taskId)).runs[0];
    assert.equal((await h.settle(first.id)).run.status, 'failed');
    await h.service.tick();
    const second = (await h.service.get(task.taskId)).runs[0];
    assert.notEqual(second.id, first.id);
    const done = (await h.settle(second.id)).run;
    assert.equal(done.status, 'succeeded');
    assert.equal(done.tableEvent!.changes[0].key, 'good');
    const cursor = (await h.service.get(task.taskId)).task.tableCursor;
    const request = {
      revision: task.revision,
      requestId: randomUUID(),
      retryRunId: first.id,
    };
    const retry = await h.service.start(task.taskId, request);
    assert.deepEqual(await h.service.start(task.taskId, request), retry);
    const retried = (await h.settle(retry.runId)).run;
    assert.equal(retried.status, 'failed');
    assert.equal(retried.retryOfRunId, first.id);
    assert.equal(retried.tableEvent!.changes[0].key, 'bad');
    assert.equal((await h.service.get(task.taskId)).task.tableCursor, cursor);
    assert.equal((await h.service.getRun(first.id)).run.status, 'failed');
    await assert.rejects(
      h.service.start(task.taskId, {
        ...request,
        requestId: randomUUID(),
        input: {},
      }),
      { code: 'TASK_TRIGGER_INVALID' },
    );
    await assert.rejects(
      h.service.start(task.taskId, {
        ...request,
        requestId: randomUUID(),
        retryRunId: second.id,
      }),
      { code: 'TASK_TRIGGER_INVALID' },
    );
    const other = await h.service.save({
      name: 'Other workflow',
      nodes: [node('read')],
    });
    await assert.rejects(
      h.service.start(other.taskId, {
        revision: other.revision,
        requestId: randomUUID(),
        retryRunId: first.id,
      }),
      { code: 'TASK_TRIGGER_INVALID' },
    );
    task = await h.service.save(
      { ...task.task.definition, enabled: false },
      task.taskId,
      task.revision,
    );
    await h.tables.putRow('delivery_inputs', 'later', { value: 3 });
    const before = (await h.service.get(task.taskId)).runs.length;
    await h.service.tick();
    assert.equal((await h.service.get(task.taskId)).runs.length, before);
    assert.equal((await h.service.get(task.taskId)).tableBacklog!.count, 1);
    task = await h.service.save(
      {
        ...task.task.definition,
        onTable: { tableId: 'delivery_inputs', operations: ['delete'] },
      },
      task.taskId,
      task.revision,
    );
    await assert.rejects(
      h.service.start(task.taskId, {
        revision: task.revision,
        requestId: randomUUID(),
        retryRunId: first.id,
      }),
      { code: 'TASK_TRIGGER_INVALID' },
    );
  } finally {
    await h.close();
  }
});

test('completed negative business outcomes persist without retries or content publication while execution faults recover', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'outcome_inputs',
      title: 'Business decisions',
      schema: { type: 'object' },
    });
    const saved = await h.service.save({
      name: 'Availability and content routing',
      enabled: true,
      onTable: { tableId: 'outcome_inputs', batchSize: 1 },
      nodes: [
        node(
          'decide',
          `const key=ctx.tableEvent!.changes[0].key;
           if(key==='outage' && !ctx.retryOfRunId) return ctx.fail('TASK_UPSTREAM_BUSY','服务暂时繁忙');
           const reason=key==='declined'?'upstream_declined':key==='empty'?'no_matches':key==='unsupported'?'not_applicable':null;
           const result={available:reason===null,reason};
           await ctx.data.put('decisions',key,{title:key,value:result});
           return result;`,
        ),
        {
          ...node(
            'publish',
            "return ctx.results.save('content','Produced content',{available:true});",
            ['decide'],
          ),
          when: { nodeId: 'decide', path: 'available', equals: true },
        },
      ],
    });
    for (const key of ['declined', 'empty', 'unsupported']) {
      await h.tables.putRow('outcome_inputs', key, {});
      await h.service.tick();
      const { run, results } = await h.settle(
        (await h.service.get(saved.taskId)).runs[0].id,
      );
      assert.equal(run.status, 'succeeded');
      assert.equal(run.retryAt, null);
      assert.equal(run.itemFailures, 0);
      assert.equal(run.steps[1].status, 'skipped');
      assert.deepEqual(results, []);
      const record = await h.service.dataGet(saved.taskId, 'decisions', key);
      assert.deepEqual(record!.value, run.steps[0].output);
      assert.equal((record!.value as { available: boolean }).available, false);
    }
    assert.equal(await createTaskStore(h.db).retryDue(saved.taskId), null);
    const count = (await h.service.get(saved.taskId)).runs.length;
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, count);
    assert.equal((await h.service.get(saved.taskId)).tableBacklog!.count, 0);

    await h.tables.putRow('outcome_inputs', 'outage', {});
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(failed.status, 'failed');
    assert.ok(failed.retryAt);
    assert.equal(
      await h.service.dataGet(saved.taskId, 'decisions', 'outage'),
      null,
    );
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    await h.service.tick();
    const recovered = await h.settle(
      (await h.service.get(saved.taskId)).runs[0].id,
    );
    assert.equal(recovered.run.trigger, 'retry');
    assert.equal(recovered.run.retryOfRunId, failed.id);
    assert.equal(recovered.run.status, 'succeeded');
    assert.equal(recovered.run.retryAt, null);
    assert.equal(recovered.results.length, 1);
    assert.deepEqual(recovered.run.steps[0].output, {
      available: true,
      reason: null,
    });
  } finally {
    await h.close();
  }
});

test('automatic table retries are durable, bounded and alternate with new content without moving cursors', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'retry_inputs',
      title: 'Retry inputs',
      schema: { type: 'object' },
    });
    const saved = await h.service.save({
      name: 'Retryable inputs',
      enabled: true,
      onTable: { tableId: 'retry_inputs', batchSize: 1 },
      nodes: [
        node(
          'check',
          "if(ctx.tableEvent?.changes[0].key==='bad') return ctx.fail('TASK_SAMPLE_FAILED','Unavailable'); return {retryOf:ctx.retryOfRunId,event:ctx.tableEvent};",
        ),
      ],
    });
    await h.tables.putRow('retry_inputs', 'bad', { n: 1 });
    await h.tables.putRow('retry_inputs', 'good', { n: 2 });
    await h.service.tick();
    const first = (await h.service.get(saved.taskId)).runs[0];
    const failed = (await h.settle(first.id)).run;
    assert.equal(failed.status, 'failed');
    assert.ok(failed.retryAt);
    assert.ok(
      Date.parse(failed.retryAt) - Date.parse(failed.finishedAt!) >= 299_000,
    );
    await h.service.tick();
    const good = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(good.status, 'succeeded');
    assert.equal(good.tableEvent!.changes[0].key, 'good');
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    assert.equal(
      (await createTaskStore(h.db).retryDue(saved.taskId))?.run.id,
      failed.id,
    );
    await h.tables.putRow('retry_inputs', 'later', { n: 3 });
    const cursor = (await h.service.get(saved.taskId)).task.tableCursor;
    await Promise.all([h.service.tick(), h.service.tick()]);
    const retry1 = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(retry1.trigger, 'retry');
    assert.equal(retry1.retryOfRunId, failed.id);
    assert.equal(retry1.retryAttempt, 1);
    assert.equal(retry1.status, 'failed');
    assert.ok(retry1.retryAt);
    assert.ok(
      Date.parse(retry1.retryAt) - Date.parse(retry1.finishedAt!) >= 1_499_000,
    );
    assert.equal((await h.service.getRun(failed.id)).run.retryAt, null);
    assert.equal((await h.service.get(saved.taskId)).task.tableCursor, cursor);
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [retry1.id],
    );
    await h.service.tick();
    const later = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(later.tableEvent!.changes[0].key, 'later');
    assert.equal(later.trigger, 'table');
    await h.service.tick();
    const retry2 = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(retry2.retryAttempt, 2);
    assert.equal(retry2.retryAt, null);
    assert.equal(retry2.retryOfRunId, retry1.id);
    const count = (await h.service.get(saved.taskId)).runs.length;
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, count);
    assert.equal(
      (await h.service.get(saved.taskId)).task.definition.enabled,
      true,
    );
  } finally {
    await h.close();
  }
});

test('automatic collection retry preserves admitted references after cleanup and exposes retry intent to dynamic code', async () => {
  const h = await harness();
  try {
    const source = await h.engine.saveSource({
      name: 'Retry fixture',
      type: 'custom',
      url: 'https://retry.example',
      code: 'export default async()=>[];',
      enabled: false,
    });
    const saved = await h.service.save({
      name: 'Retry committed input',
      enabled: true,
      onCollection: {
        sourceIds: [source.id],
        batchSize: 1,
        committedSince: '2020-01-01T00:00:00Z',
      },
      nodes: [
        node(
          'read',
          "if(!ctx.retryOfRunId) return ctx.fail('TASK_SAMPLE_FAILED','First attempt failed');return {retryOf:ctx.retryOfRunId,event:ctx.event};",
        ),
      ],
    });
    const collection = createCollectionStore(h.db);
    const r = await collection.startRun(source);
    await collection.complete(
      r.id,
      source.id,
      [{ externalId: 'a', title: 'Input A' }],
      [],
    );
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    await h.store.pruneChanges();
    await h.db.query('DELETE FROM collection_changes');
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    const cursor = (await h.service.get(saved.taskId)).task.collectionCursor;
    await h.service.tick();
    const retry = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(retry.trigger, 'retry');
    assert.equal(retry.status, 'succeeded');
    assert.equal(
      (retry.steps[0].output as { retryOf: string }).retryOf,
      failed.id,
    );
    assert.deepEqual(
      retry.collectionEvent!.changes,
      failed.collectionEvent!.changes,
    );
    assert.equal(
      (await h.service.get(saved.taskId)).task.collectionCursor,
      cursor,
    );
    assert.equal(retry.retryAt, null);
    const narrowed = await h.service.save(
      {
        ...saved.task.definition,
        onCollection: {
          ...saved.task.definition.onCollection!,
          committedSince: '2099-01-01T00:00:00Z',
        },
      },
      saved.taskId,
      saved.revision,
    );
    await assert.rejects(
      h.service.start(saved.taskId, {
        revision: narrowed.revision,
        requestId: randomUUID(),
        retryRunId: failed.id,
      }),
      { code: 'TASK_NO_ITEMS' },
    );
  } finally {
    await h.close();
  }
});

test('calendar retry keeps its original occurrence and respects disabling, cancellation and current code', async () => {
  const h = await harness();
  try {
    let saved = await h.service.save({
      name: 'Retry report',
      enabled: true,
      onSchedule: { frequency: 'daily', time: '08:00', timeZone: 'UTC' },
      nodes: [
        node(
          'report',
          "if(!ctx.retryOfRunId)return ctx.fail('TASK_SAMPLE_FAILED','Report failed');return {retryOf:ctx.retryOfRunId,occurrence:ctx.scheduleEvent};",
        ),
      ],
    });
    await h.db.query(
      "UPDATE processing_tasks SET next_run_at='2020-01-01' WHERE id=$1",
      [saved.taskId],
    );
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    const next = (await h.service.get(saved.taskId)).task.nextRunAt;
    saved = await h.service.save(
      { ...saved.task.definition, enabled: false },
      saved.taskId,
      saved.revision,
    );
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, 1);
    saved = await h.service.save(
      { ...saved.task.definition, enabled: true },
      saved.taskId,
      saved.revision,
    );
    const schedule = (await h.service.get(saved.taskId)).task.nextRunAt;
    await h.service.tick();
    const retry = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(retry.status, 'succeeded');
    assert.equal(retry.trigger, 'retry');
    assert.deepEqual(retry.scheduleEvent, failed.scheduleEvent);
    assert.equal((await h.service.get(saved.taskId)).task.nextRunAt, schedule);
    assert.ok(next);
    const manual = await h.service.start(saved.taskId, {
      revision: saved.revision,
      requestId: randomUUID(),
    });
    const m = (await h.settle(manual.runId)).run;
    assert.equal(m.status, 'failed');
    assert.equal(m.retryAt, null);
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    assert.equal(
      (await h.service.cancel(failed.id)).cancellationRequested,
      true,
    );
    assert.equal((await h.service.getRun(failed.id)).run.retryAt, null);
  } finally {
    await h.close();
  }
});

test('restart retains the remaining automatic retry budget and incompatible scope stops retry admission', async () => {
  const h = await harness();
  try {
    await h.tables.save({
      id: 'recovery_inputs',
      title: 'Recovery inputs',
      schema: { type: 'object' },
    });
    let saved = await h.service.save({
      name: 'Recovery input',
      enabled: true,
      onTable: { tableId: 'recovery_inputs', batchSize: 1 },
      nodes: [
        node(
          'read',
          "if(!ctx.retryOfRunId)return ctx.fail('TASK_SAMPLE_FAILED','Retry later');return ctx.tableEvent;",
        ),
      ],
    });
    await h.tables.putRow('recovery_inputs', 'a', { n: 1 });
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    const interrupted = {
      ...failed,
      id: randomUUID(),
      requestId: randomUUID(),
      trigger: 'retry' as const,
      retryOfRunId: failed.id,
      retryAttempt: 1,
      status: 'running' as const,
      finishedAt: null,
    };
    await h.store.insertRun(interrupted);
    await h.store.recover();
    const recovered = (await h.service.getRun(interrupted.id)).run;
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.retryAttempt, 1);
    assert.ok(recovered.retryAt);
    assert.ok(
      Date.parse(recovered.retryAt) - Date.parse(recovered.finishedAt!) >=
        1_499_000,
    );
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [interrupted.id],
    );
    saved = await h.service.save(
      {
        ...saved.task.definition,
        onTable: { tableId: 'recovery_inputs', operations: ['delete'] },
      },
      saved.taskId,
      saved.revision,
    );
    await h.service.tick();
    assert.equal((await h.service.getRun(interrupted.id)).run.retryAt, null);
    assert.equal((await h.service.get(saved.taskId)).runs.length, 2);
  } finally {
    await h.close();
  }
});

test('changing the automatic trigger family cancels stale retry admission instead of injecting the old input', async () => {
  const h = await harness();
  try {
    let saved = await h.service.save({
      name: 'Changed trigger',
      enabled: true,
      intervalSeconds: 60,
      nodes: [
        node('run', "return ctx.fail('TASK_SAMPLE_FAILED','Retry later');"),
      ],
    });
    await h.db.query(
      "UPDATE processing_tasks SET next_run_at='2020-01-01' WHERE id=$1",
      [saved.taskId],
    );
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.ok(failed.retryAt);
    saved = await h.service.save(
      { ...saved.task.definition, onCollection: {} },
      saved.taskId,
      saved.revision,
    );
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    await h.service.tick();
    assert.equal((await h.service.get(saved.taskId)).runs.length, 1);
    assert.equal((await h.service.getRun(failed.id)).run.retryAt, null);
  } finally {
    await h.close();
  }
});

test('a retry backlog cannot monopolize the only execution slot ahead of another subscriber', async () => {
  const h = await harness(undefined, {}, undefined, 1);
  try {
    await h.tables.save({
      id: 'fair_inputs',
      title: 'Inputs',
      schema: { type: 'object' },
    });
    const waiting = await h.service.save({
      name: 'Waiting subscriber',
      enabled: false,
      onTable: { tableId: 'fair_inputs', batchSize: 1 },
      nodes: [node('read', 'return ctx.tableEvent;')],
    });
    const busy = await h.service.save({
      name: 'Retrying subscriber',
      enabled: true,
      onTable: { tableId: 'fair_inputs', batchSize: 1 },
      nodes: [
        node(
          'read',
          "if(!ctx.retryOfRunId)return ctx.fail('TASK_SAMPLE_FAILED','Retry later');return 'retried';",
        ),
      ],
    });
    await h.tables.putRow('fair_inputs', 'pending', {});
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(busy.taskId)).runs[0].id)
    ).run;
    assert.equal(failed.trigger, 'table');
    const current = (await h.service.get(waiting.taskId)).task;
    await h.service.save(
      { ...current.definition, enabled: true },
      waiting.taskId,
      current.revision,
    );
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    await h.db.query(
      "UPDATE processing_tasks SET next_run_at='2020-01-01' WHERE id=$1",
      [waiting.taskId],
    );
    await h.service.tick();
    const served = (await h.service.get(waiting.taskId)).runs[0];
    assert.ok(
      served,
      'the waiting subscriber must be admitted before the busy retry',
    );
    assert.equal((await h.settle(served.id)).run.status, 'succeeded');
    assert.equal((await h.service.get(waiting.taskId)).tableBacklog!.count, 0);
    assert.equal((await h.service.get(busy.taskId)).runs.length, 1);
    // Fairness must retain, rather than cancel or lose, the due retry.
    await h.service.tick();
    const retried = (
      await h.settle((await h.service.get(busy.taskId)).runs[0].id)
    ).run;
    assert.equal(retried.trigger, 'retry');
    assert.equal(retried.status, 'succeeded');
    assert.equal(retried.retryOfRunId, failed.id);
  } finally {
    await h.close();
  }
});

test('due retries are not starved by the scan limit and idle event subscriptions', async () => {
  const h = await harness();
  try {
    const saved = await h.service.save({
      name: 'Retry before next interval',
      enabled: true,
      intervalSeconds: 86400,
      nodes: [
        node(
          'read',
          "if(!ctx.retryOfRunId)return ctx.fail('TASK_SAMPLE_FAILED','Retry later');return 'retried';",
        ),
      ],
    });
    await h.db.query(
      "UPDATE processing_tasks SET next_run_at='2020-01-01' WHERE id=$1",
      [saved.taskId],
    );
    await h.service.tick();
    const failed = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    for (let i = 0; i < 21; i++)
      await h.service.save({
        name: `Idle ${i}`,
        enabled: true,
        onCollection: {},
        nodes: [node('read')],
      });
    await h.db.query(
      "UPDATE processing_tasks SET next_run_at='2020-01-01' WHERE id<>$1",
      [saved.taskId],
    );
    await h.db.query(
      "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [failed.id],
    );
    await h.service.tick();
    // Empty subscribers rotate out of the bounded scan without an absolute
    // retry priority that could starve unrelated runnable workflows.
    await h.service.tick();
    const retry = (
      await h.settle((await h.service.get(saved.taskId)).runs[0].id)
    ).run;
    assert.equal(retry.trigger, 'retry');
    assert.equal(retry.status, 'succeeded');
  } finally {
    await h.close();
  }
});

for (const failingNode of ['read', 'transform']) {
  test(`automatic retry of ${failingNode} continues dependent nodes and triggers the downstream subscriber`, async () => {
    const h = await harness();
    try {
      await h.tables.save({
        id: 'retry_chain_inputs',
        title: 'Inputs',
        schema: { type: 'object' },
      });
      await h.tables.save({
        id: 'retry_chain_outputs',
        title: 'Outputs',
        schema: { type: 'object' },
      });
      const consumer = await h.service.save({
        name: 'Consume finished output',
        enabled: true,
        onTable: { tableId: 'retry_chain_outputs', batchSize: 1 },
        nodes: [
          node(
            'consume',
            "return ctx.results.save('received','Received',ctx.tableEvent);",
          ),
        ],
      });
      const failure = (id: string) =>
        id === failingNode
          ? "if(!ctx.retryOfRunId)return ctx.fail('TASK_SAMPLE_FAILED','Temporary execution failure');"
          : '';
      const producer = await h.service.save({
        name: 'Retry the complete chain',
        enabled: true,
        onTable: { tableId: 'retry_chain_inputs', batchSize: 1 },
        nodes: [
          node(
            'read',
            failure('read') +
              'return {value:ctx.tableEvent?.changes[0].value ?? null};',
          ),
          node(
            'transform',
            failure('transform') +
              'return {value:ctx.steps.read,transformed:true};',
            ['read'],
          ),
          {
            ...node(
              'publish',
              "await ctx.tools.call('table_rows_put',{tableId:'retry_chain_outputs',key:'result',value:{ready:true,content:ctx.steps.transform}});return {published:true};",
              ['transform'],
            ),
            tools: ['table_rows_put'],
            tables: [{ id: 'retry_chain_outputs', access: 'write' }],
          },
        ],
      });
      await h.tables.putRow('retry_chain_inputs', 'input', {
        text: 'original',
      });
      await h.service.tick();
      const failed = (
        await h.settle((await h.service.get(producer.taskId)).runs[0].id)
      ).run;
      assert.equal(failed.status, 'failed');
      assert.equal(
        failed.steps.find((s) => s.nodeId === failingNode)!.status,
        'failed',
      );
      assert.equal(
        failed.steps.find((s) => s.nodeId === 'publish')!.status,
        'skipped',
      );
      assert.equal((await h.service.get(consumer.taskId)).runs.length, 0);
      assert.equal(
        Date.parse(failed.retryAt!) - Date.parse(failed.finishedAt!),
        300_000,
      );
      const cursor = (await h.service.get(producer.taskId)).task.tableCursor;
      await h.db.query(
        "UPDATE processing_runs SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [failed.id],
      );
      await h.service.tick();
      const retry = (
        await h.settle((await h.service.get(producer.taskId)).runs[0].id)
      ).run;
      assert.equal(retry.trigger, 'retry');
      assert.equal(retry.retryOfRunId, failed.id);
      assert.equal(retry.status, 'succeeded');
      assert.deepEqual(
        retry.steps.map((s) => [s.nodeId, s.status]),
        [
          ['read', 'succeeded'],
          ['transform', 'succeeded'],
          ['publish', 'succeeded'],
        ],
      );
      assert.equal(
        (
          (await h.tables.getRow('retry_chain_outputs', 'result'))!.value as {
            ready: boolean;
          }
        ).ready,
        true,
      );
      assert.equal(
        (await h.service.get(producer.taskId)).task.tableCursor,
        cursor,
      );
      // Exercise ordinary automatic dispatch after the retry's committed output.
      for (
        let i = 0;
        i < 20 && !(await h.service.get(consumer.taskId)).runs.length;
        i++
      )
        await h.service.tick();
      const downstream = (
        await h.settle((await h.service.get(consumer.taskId)).runs[0].id)
      ).run;
      assert.equal(downstream.trigger, 'table');
      assert.equal(downstream.status, 'succeeded');
      assert.equal(
        (downstream.tableEvent!.changes[0].value as { ready: boolean }).ready,
        true,
      );
      assert.equal((await h.service.getRun(failed.id)).run.status, 'failed');
    } finally {
      await h.close();
    }
  });
}

for (const order of ['prune-first', 'expand-first'] as const)
  test(
    `collection scope and pruning serialize observed backlog: ${order}`,
    { skip: !process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN },
    async () => {
      const app = await setup();
      const query = app.db.query.bind(app.db);
      let gate = true;
      const wrap =
        (query: typeof app.db.query) => (sql: string, params?: unknown[]) => {
          if (gate && sql.includes('WITH subscribers AS MATERIALIZED')) {
            gate = false;
            sql = sql.replace(
              /FROM collection_changes(\s+)WHERE sequence/,
              'FROM collection_changes CROSS JOIN (SELECT pg_sleep(2)) AS audit_pruning_gate$1WHERE sequence',
            );
          }
          return query(sql, params);
        };
      const store = createTaskStore({
        ...app.db,
        query: wrap(query),
        transaction: (fn) =>
          app.db.transaction((tx) =>
            fn({ ...tx, query: wrap(tx.query.bind(tx)) }),
          ),
      });
      const pending = async (sourceId: string) =>
        Number(
          (
            await query(
              'SELECT count(*) AS n FROM collection_changes WHERE source_id=$1',
              [sourceId],
            )
          ).rows[0].n,
        );
      try {
        const source = await app.engine.saveSource({
          name: 'Existing source',
          type: 'custom',
          url: 'https://existing.example/',
          enabled: false,
          code: 'export default async()=>[];',
        });
        const other = await app.engine.saveSource({
          name: 'Additional source',
          type: 'custom',
          url: 'https://additional.example/',
          enabled: false,
          code: 'export default async()=>[];',
        });
        const id = randomUUID();
        const definition = taskDefinitionSchema.parse({
          name: 'Paused subscriber',
          enabled: false,
          onCollection: { sourceIds: [source.id] },
          nodes: [
            {
              id: 'read',
              name: 'Read event',
              code: 'export default async(ctx)=>ctx.event;',
            },
          ],
        });
        const saved = await store.save(id, definition);
        const collectionRun = await app.store.startRun(other);
        await app.store.complete(
          collectionRun.id,
          other.id,
          [{ externalId: 'retained', title: 'Newly covered event' }],
          [],
        );
        assert.equal(await pending(other.id), 1);
        const expand = () =>
          store.save(
            id,
            {
              ...definition,
              onCollection: { ...definition.onCollection!, sourceIds: [] },
            },
            saved!.revision,
          );
        const firstExpansion =
          order === 'expand-first' ? await expand() : undefined;
        const pruning = store.pruneChanges();
        let waiting = false;
        for (let i = 0; i < 200; i++) {
          waiting = !!(
            await query(
              "SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND query LIKE '%audit_pruning_gate%' AND wait_event='PgSleep'",
            )
          ).rows.length;
          if (waiting) break;
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.ok(
          waiting,
          'The actual prune statement must be inside its existing snapshot',
        );
        const expanded = firstExpansion ?? (await expand());
        assert.equal(expanded!.collectionCursor, saved!.collectionCursor);
        const before = await pending(other.id);
        assert.ok(before === 0 || before === 1);
        await pruning;
        const after = await pending(other.id);
        if (order === 'expand-first') assert.equal(after, 1);
        assert.equal(
          after,
          before,
          'Confirmed subscription backlog cannot disappear when older pruning completes',
        );
        await store.pruneChanges();
        assert.equal(await pending(other.id), after);
        await store.save(id, definition, expanded!.revision);
        await store.pruneChanges();
        assert.equal(await pending(other.id), 0);
      } finally {
        await app.db.close();
      }
    },
  );

test('rolled-back history cleanup retries its original scan window', async () => {
  const app = await setup();
  let rollback = false;
  const store = createTaskStore(
    {
      ...app.db,
      transaction: (fn) =>
        app.db.transaction(async (tx) => {
          const value = await fn(tx);
          if (rollback) {
            rollback = false;
            throw new Error('fixture cleanup rollback');
          }
          return value;
        }),
    },
    1,
  );
  try {
    const source = await app.engine.saveSource({
      name: 'Subscribed source',
      type: 'custom',
      url: 'https://subscribed.example/',
      enabled: false,
      code: 'export default async()=>[];',
    });
    const other = await app.engine.saveSource({
      name: 'Unmatched source',
      type: 'custom',
      url: 'https://unmatched.example/',
      enabled: false,
      code: 'export default async()=>[];',
    });
    const id = randomUUID();
    await store.save(
      id,
      taskDefinitionSchema.parse({
        name: 'Paused subscription',
        enabled: false,
        onCollection: { sourceIds: [source.id] },
        nodes: [
          {
            id: 'read',
            name: 'Read',
            code: 'export default async(ctx)=>ctx.event;',
          },
        ],
      }),
    );
    const run = await app.store.startRun(other);
    await app.store.complete(
      run.id,
      other.id,
      [
        { externalId: 'first', title: 'First' },
        { externalId: 'second', title: 'Second' },
      ],
      [],
    );
    const read = async () =>
      (
        await app.db.query(
          'SELECT sequence::text AS sequence FROM collection_changes ORDER BY sequence',
        )
      ).rows.map((r) => String(r.sequence));
    const original = await read();
    assert.equal(original.length, 2);
    rollback = true;
    await assert.rejects(store.pruneChanges(), /fixture cleanup rollback/);
    assert.deepEqual(await read(), original);
    await store.pruneChanges();
    assert.deepEqual(await read(), [original[1]]);
    await store.pruneChanges();
    assert.deepEqual(await read(), []);
  } finally {
    await app.db.close();
  }
});

test('per-node capability budgets support long segmented work and preserve the default admission limit', async () => {
  const h = await harness();
  try {
    const body =
      "for(let index=0;index<70;index++)await ctx.data.get('cache','piece-'+index);return {complete:true};";
    const ordinary = await h.service.save({
      name: 'Default call budget',
      nodes: [node('read', body)],
    });
    const limited = await h.settle((await h.start(ordinary.taskId)).runId);
    assert.equal(limited.run.status, 'failed');
    assert.equal(limited.run.steps[0].events.length, 64);
    const extended = await h.service.save({
      name: 'Segmented call budget',
      nodes: [{ ...node('read', body), maxCalls: 128 }],
    });
    const complete = await h.settle((await h.start(extended.taskId)).runId);
    assert.equal(complete.run.status, 'succeeded');
    assert.deepEqual(complete.run.steps[0].output, { complete: true });
    assert.equal(
      taskDefinitionSchema.safeParse({
        name: 'Excessive',
        nodes: [{ ...node('read'), maxCalls: 513 }],
      }).success,
      false,
    );
  } finally {
    await h.close();
  }
});

test('task model business text stays faithful while known credentials remain protected', async () => {
  const credential = 'fixture-task-known-model-credential';
  const business =
    'Bearer bonds are debt securities. Public JSON {"password":"example","token":42,"secret":false} is ordinary business data.';
  const h = await harness(async () => ({
    content: business + ' ' + credential,
    model: 'fixture',
  }));
  try {
    await h.settings.update({ apiKey: credential });
    const task = await h.service.save({
      name: 'Faithful model response',
      nodes: [
        node(
          'agent',
          "const text = await ctx.ai.run('Explain the public example', {useTools:false}); await ctx.data.put('examples','one',{title:'Original explanation',value:{text}}); await ctx.results.save('explanation','Explanation',text); return text;",
        ),
      ],
    });
    const result = await h.settle((await h.start(task.taskId)).runId);
    const expected = business + ' [redacted]';
    assert.equal(result.run.status, 'succeeded');
    assert.equal(result.run.steps[0].output, expected);
    assert.equal(result.results[0].content, expected);
    const saved = await h.service.dataGet(task.taskId, 'examples', 'one');
    assert.deepEqual(saved?.value, { text: expected });
    assert.equal(JSON.stringify(result).includes(credential), false);
  } finally {
    await h.close();
  }
});

test('imported HTTP account bindings resolve only for granted nodes and still enforce the destination policy',async()=>{
  const original=randomUUID(),local=randomUUID(),other=randomUUID();
  const lookups:string[]=[];
  let calls=0;
  const h=await harness(undefined,{
    authStore:{getConnection:async(id:string)=>{
      lookups.push(id);
      return {id,policy:{network:[{id:'read',origin:'https://prices.example',pathPrefix:'/prices',methods:['GET'],publicResponsePaths:['/total']}]},credentialTargets:[{secretName:'session',format:'secret'}]};
    }},
    auth:{resolveCredential:async(id:string)=>{assert.equal(id,local);return 'fixture-only'}},
    taskRequest:async(url:string)=>{calls++;return {url,status:200,headers:{},setCookies:[],body:Buffer.from('{"total":4}')}} ,
  } as unknown as PlatformServices);
  try{
    const execute=async(origin:string,allowed:boolean)=>{
      const saved=await h.service.save({
        name:'Read prices',resourceBindings:{http:{[original]:local}},
        nodes:[{...node('grant'),tools:['http_request'],httpAuthConnectionIds:[local]},
        {...node('call',`return ctx.tools.call('http_request',{url:'https://${origin}/prices',method:'GET',auth:{connectionId:'${original}',grant:'read',secretName:'session'}});`,['grant']),tools:['http_request'],httpAuthConnectionIds:[allowed?local:other]}],
      });
      return (await h.settle((await h.start(saved.taskId,1,{})).runId)).run;
    };
    assert.equal((await execute('prices.example',false)).errorCode,'TASK_RESOURCE_DENIED');
    assert.deepEqual(lookups,[]);
    assert.equal((await execute('other.example',true)).errorCode,'AUTH_REQUEST_DENIED');
    assert.equal((await execute('prices.example',true)).status,'succeeded');
    assert.deepEqual(lookups,[local,local]);
    assert.equal(calls,1);
  }finally{await h.close();}
});

test('workflow retry minutes apply to failures and restart, withdrawing retries preserves later input', async()=>{
  const h=await harness();
  try{
    const fail=node('check',"return ctx.fail('TASK_SAMPLE_FAILED','fixture');");
    const definition={name:'Retry timing',enabled:true,intervalSeconds:3600,nodes:[fail]};
    for(const retryMinutes of [[1],[50,25,10],[-1],[5.1],[1441]])
      assert.equal((await h.service.validate({...definition,retryMinutes})).valid,false);
    const saved=await h.service.save({...definition,retryMinutes:[15]});
    const launch=async(revision:number)=>{
      const run=await h.service.start(saved.taskId,{requestId:randomUUID(),revision},'schedule');
      return (await h.settle(run.runId)).run;
    };
    const failed=await launch(saved.revision);
    assert.equal(failed.status,'failed');
    assert.equal(failed.retryLimit,1);
    assert.equal(Date.parse(failed.retryAt!)-Date.parse(failed.finishedAt!),15*60000);
    assert.equal((await h.service.get(saved.taskId)).runs[0].retryLimit,1);
    assert.equal((await h.service.list()).find(t=>t.id===saved.taskId)?.lastAutomaticRun?.retryLimit,1);
    await h.db.query("UPDATE processing_runs SET status='running',finished_at=NULL,retry_at=NULL WHERE id=$1",[failed.id]);
    await h.store.recover();
    const interrupted=(await h.service.getRun(failed.id)).run;
    assert.equal(interrupted.status,'interrupted');
    assert.ok(Math.abs(Date.parse(interrupted.retryAt!)-Date.parse(interrupted.finishedAt!)-15*60000)<100);
    const next=await h.service.save({...definition,retryMinutes:[]},saved.taskId,saved.revision);
    assert.equal((await h.service.getRun(failed.id)).run.retryAt,null);
    // A previously admitted run can finish after an operator withdrew retries.
    await h.db.query("UPDATE processing_runs SET status='running',finished_at=NULL WHERE id=$1",[failed.id]);
    await h.store.recover();
    assert.equal((await h.service.getRun(failed.id)).run.retryAt,null);
    await h.db.query("UPDATE processing_tasks SET next_run_at=clock_timestamp()-interval '1 second' WHERE id=$1",[saved.taskId]);
    const later=await launch(next.revision);
    assert.equal(later.status,'failed');
    assert.equal(later.retryAt,null);
    await h.db.query("UPDATE processing_runs SET status='running',finished_at=NULL WHERE id=$1",[later.id]);
    await h.store.recover();
    assert.equal((await h.service.getRun(later.id)).run.retryAt,null);
  }finally{await h.close();}
});

test('topic workflow creation attaches the starter atomically and refuses a stale topic', async t => {
  const h=await harness();
  t.after(h.close);
  const {createTopicService}=await import('../src/topics/service.ts');
  const {readBundled}=await import('../src/applications/packages.ts');
  const topics=createTopicService(h.db);
  const saved=await topics.save({definition:{name:'Orders'}});
  const topic={id:saved.id,revision:saved.revision};
  const {manifest}=await readBundled('workflows');
  for (const starter of manifest.starters!) {
    const definition={name:starter.title,input:{rows:[]},nodes:[{id:'start',name:starter.title,tools:[],code:starter.code}]};
    const args={definition,topic};
    const {taskId}=await h.tools.invoke('tasks_save',args) as {taskId:string};
    const next=await topics.get(topic.id);
    assert.equal(next.taskIds.at(-1),taskId);
    assert.equal(next.revision,topic.revision+1);
    await assert.rejects(h.tools.invoke('tasks_save',args),{code:'TOPIC_REVISION_CONFLICT'});
    assert.equal((await h.service.list()).length,next.taskIds.length);
    topic.revision=next.revision;
  }
});

test('application compute tools need an explicit grant at both ends and withdrawal gates a published workflow',async t=>{
  const {openApplications}=await import('../src/applications/catalog.ts');
  const base=await setup();
  t.after(()=>base.db.close());
  const apps=await openApplications(base.db);
  const h=await harness(undefined,{applications:apps,operationExecutor:fixtureExecute});
  t.after(h.close);
  const name='topics__calculate_amount';
  const contract=async()=> (await h.tools.invoke('tasks_contract',{}) as {platformTools:string[]}).platformTools;
  const define=(workflow:boolean,multiplier=3)=>apps.changeOperation({
    id:'topics',revision:apps.list().revision,action:'save',operation:{
      name,title:'Calculate amount',description:'Compute a total',group:'topics',
      handler:{kind:'compute',workflow,input:{units:'integer'},code:`export default ({input}:import('@omniweaver/operation').Input)=>Number(input.units)*${multiplier}`},
    }
  });
  const code=`import type {TaskContext} from '@omniweaver/task';
    export default async (ctx:TaskContext)=>ctx.tools.call('${name}',{units:7});`;
  const definition={name:'Local computation',nodes:[{id:'calc',name:'Calculation',tools:[name],code}]};
  await define(false);
  assert.ok(!(await contract()).includes(name));
  await assert.rejects(h.service.save(definition),{code:'TASK_TOOL_DENIED'});
  await define(true);
  assert.ok((await contract()).includes(name));
  const components=await h.tools.invoke('platform_components',{}) as {components:{id:string;runtime:string[];authoring:string[]}[]};
  const owner=components.components.find(component=>component.id==='topics')!;
  assert.ok(owner.authoring.includes(name)&&owner.runtime.includes(name));
  const denied=await h.service.save({...definition,nodes:[{...definition.nodes[0],tools:[]}]});
  const ungranted=await h.settle((await h.start(denied.taskId)).runId);
  assert.equal(ungranted.run.status,'failed');
  const saved=await h.service.save({...definition,input:{},nodes:[{...definition.nodes[0],outputSchema:{type:'object'}}],service:{name:'biz_compute_amount',outputNode:'calc',description:'Calculate total'},inputSchema:{type:'object'}});
  const run=async()=> (await h.settle((await h.start(saved.taskId)).runId)).run;
  const first=await run();
  assert.equal(first.status,'succeeded');
  assert.deepEqual(first.steps[0].output,{result:21});
  await define(true,4);
  assert.deepEqual((await run()).steps[0].output,{result:28});
  await define(false);
  assert.equal(h.service.publications().length,0);
  await assert.rejects(run(),{code:'APPLICATION_DISABLED'});
  await define(true);
  assert.equal(h.service.publications()[0].name,'biz_compute_amount');
  await apps.change({id:'topics',action:'disable',revision:apps.list().revision});
  await assert.rejects(run(),{code:'APPLICATION_DISABLED'});
});
