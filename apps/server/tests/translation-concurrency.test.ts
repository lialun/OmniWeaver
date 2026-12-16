import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { taskDefinitionSchema } from '../src/tasks/contracts.ts';
import {
  createArticleTranslations,
  translationInputTool,
  translationSaveTool,
} from '../src/source/translation.ts';

const native = { skip: !process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN };
async function fixture() {
  const app = await setup();
  try {
    const { db, store, engine, settingsStore } = app;
    const taskStore = createTaskStore(db),
      taskId = randomUUID(),
      runId = randomUUID();
    const definition = taskDefinitionSchema.parse({
      name: 'Translation race fixture',
      enabled: true,
      onCollection: { contentKinds: ['document'] },
      nodes: [
        {
          id: 'translate',
          name: 'Translate',
          code: 'export default async()=>null;',
          tools: [translationInputTool, translationSaveTool],
        },
      ],
    });
    await taskStore.save(taskId, definition);
    await db.query(
      "INSERT INTO processing_runs(id,task_id,revision,definition,request_id,trigger,input,steps) VALUES($1,$2,1,$3::jsonb,$4,'manual','null','[]')",
      [runId, taskId, JSON.stringify(definition), randomUUID()],
    );
    const translations = createArticleTranslations({
      db,
      settings: settingsStore,
      getTask: taskStore.get,
      modelReady: async () => true,
    });
    await translations.configure({ enabled: true, taskId });
    const source = await engine.saveSource({
      name: 'Fixture',
      type: 'custom',
      url: 'https://fixture.example',
      code: 'export default async()=>[];',
    });
    const collect = await store.startRun(source);
    await store.complete(collect.id, source.id, [
      {
        externalId: 'one',
        title: 'Public article',
        content: 'Original English body.',
      },
    ]);
    const item = (await store.listItems(source.id, 1, 0))[0];
    const run = {
      id: runId,
      taskId,
      itemIds: [item.id],
      manualSelection: true,
    };
    const input = await translations.input(item.id, run);
    assert.equal(input.state, 'ready');
    if (input.state !== 'ready') throw Error('Fixture input unavailable');
    return {
      ...app,
      translations,
      run,
      identity: {
        itemId: item.id,
        contentHash: item.contentHash,
        language: input.language,
      },
    };
  } catch (error) {
    await app.db.close();
    throw error;
  }
}
async function waitForBlockedInsert(
  h: Awaited<ReturnType<typeof fixture>>,
  count: number,
) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await h.db.query(
      "SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%INSERT INTO item_translations%'",
    );
    if (Number(result.rows[0].n) === count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw Error('Fixture did not reach the conflicting INSERT snapshots');
}

test(
  'concurrent translation saves preserve the first completed same-version result unless explicitly replaced',
  native,
  async () => {
    const h = await fixture(),
      release = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const pending: Promise<unknown>[] = [];
    try {
      await h.db
        .exec(`CREATE FUNCTION gate_translation_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(587301); RETURN NEW; END $$;
      CREATE TRIGGER gate_translation_fixture BEFORE INSERT ON item_translations FOR EACH ROW EXECUTE FUNCTION gate_translation_fixture()`);
      const held = h.db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(587301)');
        entered.resolve();
        await release.promise;
      });
      pending.push(held);
      await entered.promise;
      const first = h.translations.save(
        {
          ...h.identity,
          status: 'translated',
          translation: { content: 'Verified complete translation' },
        },
        h.run,
      );
      pending.push(first);
      await waitForBlockedInsert(h, 1);
      const second = h.translations.save(
        { ...h.identity, status: 'failed', reason: 'model_error' },
        h.run,
      );
      pending.push(second);
      await waitForBlockedInsert(h, 2);
      release.resolve();
      await held;
      const results = await Promise.all([first, second]);
      assert.equal(
        await h.translations.status(h.identity.itemId, h.identity.contentHash),
        'translated',
      );
      assert.deepEqual(results, [{ saved: true }, { saved: false }]);
      assert.deepEqual(
        await h.translations.save(
          {
            ...h.identity,
            status: 'translated',
            replaceCompleted: true,
            translation: { content: 'Explicit refreshed translation' },
          },
          h.run,
        ),
        { saved: true },
      );
      const stored = await h.db.query(
        'SELECT translation FROM item_translations WHERE item_id=$1',
        [h.identity.itemId],
      );
      assert.equal(
        (stored.rows[0].translation as { content: string }).content,
        'Explicit refreshed translation',
      );
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
      await h.db.close();
    }
  },
);

for (const replaceCompleted of [false, true])
  test(
    `a translation save cannot replace a concurrently committed newer source version: replaceCompleted=${replaceCompleted}`,
    native,
    async () => {
      const h = await fixture(),
        release = Promise.withResolvers<void>(),
        entered = Promise.withResolvers<void>();
      const pending: Promise<unknown>[] = [];
      const nextHash = 'b'.repeat(64);
      try {
        const updated = h.db.transaction(async (tx) => {
          await tx.query(
            'UPDATE collected_items SET content_hash=$2,content=$3 WHERE id=$1',
            [h.identity.itemId, nextHash, 'Updated original body.'],
          );
          await tx.query(
            "INSERT INTO item_translations(item_id,target_language,content_hash,translation,status,task_run_id) VALUES($1,$2,$3,$4::jsonb,'translated',$5)",
            [
              h.identity.itemId,
              h.identity.language,
              nextHash,
              JSON.stringify({
                language: h.identity.language,
                content: 'Current translation',
              }),
              h.run.id,
            ],
          );
          entered.resolve();
          await release.promise;
        });
        pending.push(updated);
        await entered.promise;
        const stale = h.translations.save(
          {
            ...h.identity,
            status: 'translated',
            replaceCompleted,
            translation: { content: 'Outdated translation' },
          },
          h.run,
        );
        pending.push(stale);
        await waitForBlockedInsert(h, 1);
        release.resolve();
        await updated;
        assert.deepEqual(await stale, { saved: false });
        const stored = (
          await h.db.query(
            'SELECT content_hash,translation FROM item_translations WHERE item_id=$1',
            [h.identity.itemId],
          )
        ).rows[0];
        assert.equal(stored.content_hash, nextHash);
        assert.equal(
          (stored.translation as { content: string }).content,
          'Current translation',
        );
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
        await h.db.close();
      }
    },
  );
