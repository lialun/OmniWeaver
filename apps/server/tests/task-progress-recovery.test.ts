import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import type { OmniToolRegistry } from '../src/ai/tools/index.ts';
import type { Database, SqlSession } from '../src/persistence/database.ts';
import { randomUUID } from 'node:crypto';

for (const trigger of ['interval', 'table'] as const) {
  test(`${trigger} admission rolls back its run and input acknowledgement when schedule persistence fails`, async () => {
    const app = await setup();
    let failSchedule = false;
    const intercept = (session: SqlSession): SqlSession => ({
      ...session,
      async query(sql, params) {
        if (
          failSchedule &&
          sql.includes(
            'UPDATE processing_tasks SET next_run_at=clock_timestamp()+',
          )
        ) {
          failSchedule = false;
          throw new Error('Fixture schedule persistence failed');
        }
        return session.query(sql, params);
      },
    });
    const db: Database = {
      ...app.db,
      ...intercept(app.db),
      transaction: (fn) => app.db.transaction((tx) => fn(intercept(tx))),
    };
    const store = createTaskStore(db);
    const tables = createTableService(app.db);
    const llm = { chat: async () => ({ content: 'unused', model: 'fixture' }) };
    const service = createTaskService({
      store,
      execute: fixtureExecute,
      llm,
      settings: createLlmSettings(app.settingsStore, llm),
      tools: () => {
        throw Error('Fixture does not call tools');
      },
    });
    try {
      await tables.save({
        id: 'admission_inputs',
        title: 'Inputs',
        schema: { type: 'object' },
      });
      const saved = await service.save({
        name: 'Atomic admission fixture',
        enabled: true,
        intervalSeconds: 60,
        ...(trigger === 'table'
          ? { onTable: { tableId: 'admission_inputs', batchSize: 1 } }
          : {}),
        nodes: [
          {
            id: 'read',
            name: 'Read input',
            code: 'import type {TaskContext,Json} from "@omniweaver/task"; export default async function(ctx:TaskContext):Promise<Json>{return ctx.tableEvent ?? ctx.input;}',
          },
        ],
      });
      if (trigger === 'table')
        await tables.putRow('admission_inputs', 'first', { value: 1 });
      const before = (await service.get(saved.taskId)).task;
      const input = { revision: saved.revision, requestId: randomUUID() };
      failSchedule = true;
      await assert.rejects(
        service.start(saved.taskId, input),
        /Fixture schedule persistence failed/,
      );
      const rejected = await service.get(saved.taskId);
      assert.equal(
        rejected.runs.length,
        0,
        'failed admission must not leave a permanently running record',
      );
      assert.equal(rejected.task.nextRunAt, before.nextRunAt);
      assert.equal(rejected.task.tableCursor, before.tableCursor);
      if (trigger === 'table') assert.equal(rejected.tableBacklog?.count, 1);
      const started = await service.start(saved.taskId, input);
      let run = (await service.getRun(started.runId)).run;
      for (let i = 0; i < 300 && run.status === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        run = (await service.getRun(started.runId)).run;
      }
      assert.equal(run.status, 'succeeded');
      assert.ok(
        Date.parse((await service.get(saved.taskId)).task.nextRunAt) >
          Date.parse(before.nextRunAt),
      );
      if (trigger === 'table') {
        assert.equal(run.tableEvent?.changes[0].key, 'first');
        assert.equal((await service.get(saved.taskId)).tableBacklog?.count, 0);
      }
    } finally {
      await service.close();
      await app.db.close();
    }
  });
}

for (const failure of [
  'progress',
  'terminal',
  'two-progress-writes',
] as const) {
  test(`task persistence recovers after ${failure} without an orphaned run or replayed execution`, async () => {
    const app = await setup();
    const store = createTaskStore(app.db);
    const tables = createTableService(app.db);
    const llm = { chat: async () => ({ content: 'unused', model: 'fixture' }) };
    const tools: OmniToolRegistry = {
      definitions: () => [],
      entries: () => [],
      groups: () => [],
      call: async () => {
        throw new Error('Unexpected fixture tool call');
      },
      invoke: async () => {
        throw new Error('Unexpected fixture tool call');
      },
    };
    let executions = 0;
    let failures = 0;
    const progress = store.progress;
    store.progress = async (snapshot) => {
      const target =
        failure === 'terminal'
          ? snapshot.status === 'succeeded'
          : snapshot.status === 'running';
      const count = failure === 'two-progress-writes' ? 2 : 1;
      if (target && failures < count) {
        failures++;
        throw new Error('Fixture transient persistence failure');
      }
      return progress(snapshot);
    };
    const service = createTaskService({
      store,
      llm,
      settings: createLlmSettings(app.settingsStore, llm),
      tools: () => tools,
      execute: async (...args) => {
        executions++;
        return fixtureExecute(...args);
      },
    });
    const settle = async (id: string) => {
      for (let i = 0; i < 300; i++) {
        const { run } = await service.getRun(id);
        if (run.status !== 'running') return run;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error('Run remained orphaned after the executor settled');
    };
    try {
      await tables.save({
        id: 'progress_inputs',
        title: 'Inputs',
        schema: { type: 'object' },
      });
      const saved = await service.save({
        name: 'Progress recovery fixture',
        enabled: true,
        onTable: { tableId: 'progress_inputs', batchSize: 1 },
        nodes: [
          {
            id: 'read',
            name: 'Read input',
            code: "import type {TaskContext,Json} from '@omniweaver/task'; export default async function(ctx:TaskContext):Promise<Json>{return ctx.tableEvent;}",
          },
        ],
      });
      await tables.putRow('progress_inputs', 'first', { value: 1 });
      await service.tick();
      const first = await settle((await service.get(saved.taskId)).runs[0].id);
      const failedBeforeExecution = failure === 'two-progress-writes';
      assert.equal(
        first.status,
        failedBeforeExecution ? 'failed' : 'succeeded',
      );
      assert.equal(executions, failedBeforeExecution ? 0 : 1);
      assert.equal(failures, failedBeforeExecution ? 2 : 1);
      if (failedBeforeExecution) assert.ok(first.retryAt);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await tables.putRow('progress_inputs', 'second', { value: 2 });
      await service.tick();
      const next = (await service.get(saved.taskId)).runs[0];
      assert.notEqual(next.id, first.id);
      const second = await settle(next.id);
      assert.equal(second.status, 'succeeded');
      assert.equal(second.tableEvent?.changes[0].key, 'second');
      assert.equal((await service.get(saved.taskId)).tableBacklog?.count, 0);
      assert.equal(executions, failedBeforeExecution ? 1 : 2);
    } finally {
      await service.close();
      await app.db.close();
    }
  });
}
