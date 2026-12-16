import { createRepairService } from './repair-fixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createNodeRuntime } from '@omniweaver/runtime';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import { setup } from './helpers.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createRepairStore } from '../src/persistence/repair-store.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';

for (const stage of ['capacity', 'execute'] as const)
  test(`automatic repair distinguishes ${stage} deadline without losing manual diagnosis`, async () => {
    const app = await setup();
    let modelCalls = 0;
    const llm = {
      chat: async () => {
        modelCalls++;
        return {
          model: 'fixture',
          content: JSON.stringify({
            outcome: 'unfixable',
            diagnosis: 'Fixture only.',
          }),
        };
      },
    };
    const settings = createLlmSettings(app.settingsStore, llm);
    const conversations = createConversationStore(app.db);
    const slots = { active: 1 };
    const runtime = createNodeRuntime({
      root: '/unused-capacity-fixture',
      sharedSlots: slots,
      maxConcurrent: 1,
    });
    const engine = createCollectorEngine({
      store: app.store,
      timeoutMs: 30,
      capabilities: () => ({}),
      execute:
        stage === 'capacity'
          ? runtime.execute
          : async (options) => {
              options.onPhase?.('execute');
              await new Promise<void>((resolve) => {
                options.signal!.addEventListener('abort', () => resolve(), {
                  once: true,
                });
                if (options.signal!.aborted) resolve();
              });
              options.onPhase?.('cleanup');
              throw Error('EXECUTION_CANCELLED');
            },
    });
    const repair = createRepairService({
      engine,
      store: createRepairStore(app.db),
      settings,
      llm,
      conversations,
    });
    try {
      await settings.update({
        enabled: true,
        autoRepair: true,
        endpoint: 'https://model.example',
        model: 'fixture',
        apiKey: 'fixture-only',
      });
      const source = await engine.saveSource({
        name: 'Capacity fixture',
        type: 'custom',
        url: 'https://example.com',
        enabled: true,
        code: 'export default async () => [];',
      });
      const run = await engine.runSource(source.id);
      assert.equal(run.status, 'failed');
      assert.equal(
        run.error,
        stage === 'capacity' ? 'EXECUTION_LIMIT' : 'SANDBOX_TIMEOUT',
      );
      assert.equal(
        slots.active,
        1,
        'waiting never owns or releases the existing slot',
      );
      for (const minutes of [300, 250])
        await app.db.query(
          `INSERT INTO collection_runs(id,source_id,code_hash,status,started_at,finished_at,item_count,error,logs)
          VALUES($1,$2,$3,'failed',clock_timestamp()-$4*interval '1 minute',clock_timestamp()-$4*interval '1 minute',0,$5,'')`,
          [randomUUID(), source.id, source.codeHash, minutes, run.error],
        );
      await app.db.query(
        "UPDATE sources SET consecutive_failures=3,failing_since=clock_timestamp()-interval '5 hours' WHERE id=$1",
        [source.id],
      );
      await repair.maybeRepair(source.id);
      let records = await repair.list(source.id);
      for (
        let attempt = 0;
        stage === 'execute' &&
        (!records.length ||
          records.some((record) => record.status === 'running')) &&
        attempt < 500;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        records = await repair.list(source.id);
      }
      assert.ok(records.every((record) => record.status !== 'running'));
      if (stage === 'capacity') {
        assert.equal(
          modelCalls,
          0,
          'a collector edit cannot create host execution capacity',
        );
        assert.deepEqual(records, []);
        assert.deepEqual(
          await conversations.list({ limit: 10, offset: 0 }),
          [],
        );
        assert.equal(run.error, 'EXECUTION_LIMIT');
        const manual = await repair.repair(source.id);
        assert.equal(manual.trigger, 'manual');
        assert.equal(manual.status, 'unfixable');
        assert.ok(
          modelCalls > 0,
          'explicit manual diagnosis is still available',
        );
      } else {
        assert.ok(
          modelCalls > 0,
          'real execution timeout remains eligible for diagnosis',
        );
        assert.equal(records.length, 1);
        assert.equal(run.error, 'SANDBOX_TIMEOUT');
      }
    } finally {
      await repair.close();
      await app.db.close();
    }
  });
