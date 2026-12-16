import { createRepairService } from './repair-fixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createCollectorEngine } from '@omniweaver/collector-engine';
import {
  createCollectorCapabilities,
  createFileAssetStore,
} from '@omniweaver/collector-sdk/host';
import { setup } from './helpers.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { createRepairStore } from '../src/persistence/repair-store.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import {
  isRepairableFailure,
} from '../applications/repair/host/lifecycle.ts';

for (const failure of ['host-permission', 'invalid-input'] as const) {
  test(`automatic repair distinguishes an SDK ${failure} failure without losing manual diagnosis`, async () => {
    const app = await setup();
    const directory = await mkdtemp(join(tmpdir(), 'ow-sdk-host-fault-'));
    let modelCalls = 0;
    const llm = {
      chat: async () => {
        modelCalls++;
        return {
          model: 'fixture',
          content: JSON.stringify({
            outcome: 'unfixable',
            diagnosis: 'Fixture diagnosis.',
          }),
        };
      },
    };
    const settings = createLlmSettings(app.settingsStore, llm);
    const conversations = createConversationStore(app.db);
    const assets = createFileAssetStore(directory, async () => {
      throw Object.assign(new Error('fixture-private storage failure'), {
        code: 'EACCES',
      });
    });
    const engine = createCollectorEngine({
      store: app.store,
      execute: fixtureExecute,
      capabilities: () => createCollectorCapabilities({ assets }),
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
        apiKey: 'fixture-only-key',
      });
      const source = await engine.saveSource({
        name: 'SDK failure fixture',
        type: 'custom',
        url: 'https://fixture.example/',
        enabled: true,
        intervalSeconds: 600,
        code: `import type {CollectorContext} from '@omniweaver/collector-sdk';export default async function(ctx:CollectorContext){await ctx.assets.put({base64:'${failure === 'invalid-input' ? 'invalid' : 'ZmFrZQ=='}',contentType:'image/png'});return [];}`,
      });
      const run = await engine.runSource(source.id);
      assert.equal(run.status, 'failed');
      assert.equal(
        run.error,
        failure === 'host-permission'
          ? 'SDK_OPERATION_FAILED'
          : 'INVALID_ASSET_ARGUMENT',
      );
      assert.doesNotMatch(run.logs, /fixture-private/);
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
        isRepairableFailure(run.error) && attempt < 500;
        attempt++
      ) {
        records = await repair.list(source.id);
        if (records.length && records[0].status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (failure === 'host-permission') {
        assert.equal(
          modelCalls,
          0,
          'A collector edit cannot repair host file permissions.',
        );
        assert.deepEqual(records, []);
        assert.equal(
          (await conversations.list({ limit: 10, offset: 0 })).length,
          0,
        );
        const manual = await repair.repair(source.id);
        assert.equal(manual.trigger, 'manual');
        assert.equal(manual.status, 'unfixable');
        assert.ok(
          modelCalls > 0,
          'Explicit manual diagnosis remains available.',
        );
      } else {
        assert.ok(
          modelCalls > 0,
          'Source argument errors retain automatic repair eligibility.',
        );
        assert.equal(records.length, 1);
        assert.equal(records[0].trigger, 'auto');
        assert.equal(records[0].status, 'unfixable');
      }
      assert.equal((await app.store.getSource(source.id))?.code, source.code);
    } finally {
      await repair.close();
      await app.db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
