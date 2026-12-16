import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { preserveAssetReferences } from '../src/persistence/asset-references.ts';
import { createTableService } from '../src/tables/service.ts';
import { createRetention } from '../src/source/retention.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createConversationStore } from '../src/persistence/conversation-store.ts';
import { createTaskQuestionService } from '../src/tasks/questions.ts';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import { setup } from './helpers.ts';

async function fixture() {
  const app = await setup();
  const root = await mkdtemp(join(tmpdir(), 'ow-media-publication-'));
  const assets = createFileAssetStore(root);
  const source = await app.engine.saveSource({
    name: 'Publication fixture',
    type: 'custom',
    url: 'https://fixture.example/',
    code: 'export default async()=>[];',
    enabled: false,
  });
  const asset = await assets.save({
    sourceId: source.id,
    bytes: Buffer.from('publication fixture'),
    contentType: 'image/png',
    sourceUrl: 'https://fixture.example/media',
  });
  const value = { image: asset.assetId, nested: { assetId: asset.assetId } };
  const tables = createTableService(app.db, preserveAssetReferences(assets));
  await tables.save({
    id: 'publication_fixture',
    title: 'Publication fixture',
    schema: { type: 'object', additionalProperties: true },
  });
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const retention = createRetention({
    db: app.db,
    store: {
      ...app.store,
      async isAssetHeldOutsideSource(...args) {
        checking.resolve();
        return app.store.isAssetHeldOutsideSource(...args);
      },
    },
    locks: createLockManager(),
    invalidate: () => {},
    assets: {
      ...assets,
      async release(...args: Parameters<typeof assets.release>) {
        entered.resolve();
        await proceed.promise;
        return assets.release(...args);
      },
    },
  });
  await app.db.query(
    'INSERT INTO media_cleanup(source_id,asset_id) VALUES($1,$2)',
    [source.id, asset.assetId],
  );
  return {
    ...app,
    assets,
    source,
    asset,
    value,
    tables,
    retention,
    entered,
    proceed,
    checking,
    async close() {
      proceed.resolve();
      await retention.close();
      await app.db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('media cleanup rechecks committed references inside the file release lock', async () => {
  const f = await fixture();
  try {
    const cleaning = f.retention.tick();
    await f.entered.promise;
    await f.tables.putRow('publication_fixture', 'image', f.value);
    f.proceed.resolve();
    await cleaning;
    assert.ok(
      await f.assets.get(f.asset.assetId),
      'A reference committed before release must retain its media.',
    );
  } finally {
    await f.close();
  }
});

test('media cleanup waits for an admitted table publication before testing references', async () => {
  const f = await fixture();
  const commitEntered = Promise.withResolvers<void>();
  const commitAllowed = Promise.withResolvers<void>();
  let publishing: Promise<unknown> | undefined;
  try {
    const tables = createTableService(
      {
        ...f.db,
        async transaction(operation) {
          // Pause before acquiring a database client/transaction, after the file locks.
          commitEntered.resolve();
          await commitAllowed.promise;
          return f.db.transaction(operation);
        },
      },
      preserveAssetReferences(f.assets),
    );
    let cleaned = false;
    const cleaning = f.retention.tick().then(() => {
      cleaned = true;
    });
    await f.entered.promise;
    publishing = tables.applyRows('publication_fixture', [
      { operation: 'put', key: 'image', value: f.value },
    ]);
    await commitEntered.promise;
    f.proceed.resolve();
    const prematurelyChecked = await Promise.race([
      f.checking.promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
    ]);
    assert.equal(
      prematurelyChecked,
      false,
      'The final reference read must wait for publication ownership.',
    );
    assert.equal(
      cleaned,
      false,
      'Cleanup cannot pass a pending reference publication.',
    );
    assert.ok(await f.assets.metadata(f.asset.assetId));
    commitAllowed.resolve();
    await publishing;
    await cleaning;
    assert.ok(await f.assets.get(f.asset.assetId));
  } finally {
    commitAllowed.resolve();
    await publishing;
    await f.close();
  }
});

for (const owner of [
  'task-data',
  'run-result',
  'run-progress',
  'run-admission',
  'conversation',
  'question',
] as const) {
  test(`${owner} uses the same media publication lock before acquiring database ownership`, async () => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const allow = Promise.withResolvers<void>();
    let holding: Promise<void> | undefined;
    let publishing: Promise<unknown> | undefined;
    try {
      const taskId = randomUUID(),
        runId = randomUUID();
      const definition = JSON.stringify(taskDefinitionSchema.parse({
        name: 'Publication fixture',
        nodes: [{ id: 'step', name: 'Step', code: 'export default async()=>null;' }],
      }));
      await f.db.query(
        'INSERT INTO processing_tasks(id,definition) VALUES($1,$2::jsonb)',
        [taskId, definition],
      );
      await f.db.query(
        "INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps,status) VALUES($1,$2,1,$4::jsonb,$3,'manual','null','[]','succeeded')",
        [runId, taskId, randomUUID(), definition],
      );
      const guard = preserveAssetReferences(f.assets);
      const tasks = createTaskStore(f.db, undefined, guard);
      const run = (await tasks.getRun(runId))!;
      const conversations = createConversationStore(f.db, guard);
      const conversation =
        owner === 'conversation'
          ? await conversations.create({
              kind: 'internal_chat',
              title: 'Publication fixture',
            })
          : undefined;
      holding = f.assets.withReferences([f.asset.assetId], async () => {
        entered.resolve();
        await allow.promise;
      });
      await entered.promise;
      if (owner === 'task-data')
        publishing = tasks.data.put(run, 'step', 'fixture', 'image', {
          title: 'Image',
          value: f.value,
          text: '',
        });
      if (owner === 'run-result')
        publishing = tasks.saveResult(run, 'step', 'image', 'Image', f.value);
      if (owner === 'run-admission')
        publishing = tasks.insertRun({
          ...run,
          id: randomUUID(),
          requestId: randomUUID(),
          input: f.value,
        });
      if (owner === 'run-progress')
        publishing = tasks.progress({
          ...run,
          steps: [
            {
              nodeId: 'step',
              status: 'succeeded',
              input: null,
              output: f.value,
              startedAt: null,
              finishedAt: null,
              errorCode: null,
              events: [],
            },
          ],
        });
      if (owner === 'conversation')
        publishing = conversations.append(
          conversation!.id,
          'assistant',
          f.value,
        );
      if (owner === 'question')
        publishing = createTaskQuestionService(f.db, guard).ask({
          taskId,
          key: 'image',
          title: 'Image',
          question: 'Which image?',
          assetIds: [f.asset.assetId],
          context: f.value,
        });
      assert.equal(
        await f.store.isAssetHeldOutsideSource(f.asset.assetId, f.source.id),
        false,
        'An operation waiting for the file cannot begin its persistence transaction.',
      );
      allow.resolve();
      await holding;
      await publishing;
      assert.equal(
        await f.store.isAssetHeldOutsideSource(f.asset.assetId, f.source.id),
        true,
      );
    } finally {
      allow.resolve();
      await holding;
      await publishing;
      await f.close();
    }
  });
}

test('asset reference locks use one order, release after failure and preserve opaque JSON values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-media-reference-lock-'));
  try {
    const assets = createFileAssetStore(root);
    const a = 'a'.repeat(64),
      b = 'b'.repeat(64);
    const guard = preserveAssetReferences(assets);
    await assert.rejects(
      guard({ key: a }, async () => {
        throw new Error('fixture rollback');
      }),
      /fixture rollback/,
    );
    const values = await Promise.all([
      guard([a, b, a], async () => 'first'),
      guard([b, a], async () => 'second'),
    ]);
    assert.deepEqual(values, ['first', 'second']);
    assert.equal(
      await guard({ opaqueBusinessKey: a }, async () => 'saved'),
      'saved',
      'Generic JSON does not acquire new media-field/existence requirements.',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const owner of [
  'table-event-snapshot',
  'question-without-conversation',
] as const) {
  test(`media retained by ${owner} survives after the original delivery evidence is gone`, async () => {
    const f = await fixture();
    try {
      const taskId = randomUUID();
      await f.db.query(
        "INSERT INTO processing_tasks(id,definition) VALUES($1,'{}')",
        [taskId],
      );
      if (owner === 'table-event-snapshot') {
        await f.db.query(
          "INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps,status,table_event) VALUES($1,$2,1,'{}',$3,'table','null','[]','succeeded',$4::jsonb)",
          [
            randomUUID(),
            taskId,
            randomUUID(),
            JSON.stringify({
              kind: 'table',
              tableId: 'publication_fixture',
              after: '0',
              through: '1',
              changes: [
                {
                  sequence: '1',
                  key: 'image',
                  operation: 'put',
                  value: f.value,
                },
              ],
            }),
          ],
        );
      } else {
        const questions = createTaskQuestionService(
          f.db,
          preserveAssetReferences(f.assets),
        );
        const { question } = await questions.ask({
          taskId,
          key: 'image',
          title: 'Image',
          question: 'Which image?',
          assetIds: [f.asset.assetId],
        });
        await createConversationStore(f.db).delete(question.conversationId!);
        assert.equal(
          (await questions.get(taskId, 'image')).question?.conversationId,
          null,
        );
      }
      f.proceed.resolve();
      await f.retention.tick();
      assert.ok(await f.assets.get(f.asset.assetId));
      await f.db.query('DELETE FROM processing_tasks WHERE id=$1', [taskId]);
      await f.db.exec('UPDATE media_cleanup SET retry_at=clock_timestamp()');
      await f.retention.tick();
      assert.equal(
        await f.assets.get(f.asset.assetId),
        undefined,
        'Removing the final owner permits reclamation.',
      );
    } finally {
      await f.close();
    }
  });
}
