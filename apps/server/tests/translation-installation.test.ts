import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openApplications } from '../src/applications/catalog.ts';
import { installTranslation } from '../src/source/translation-installation.ts';
import {
  taskDefinitionSchema,
  type ProcessingTask,
} from '../src/tasks/contracts.ts';
import { setup } from './helpers.ts';

test('translation projections and intake follow live activation while deletion always honors the binding', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db);
  const now = new Date().toISOString();
  const task: ProcessingTask = {
    id: randomUUID(),
    revision: 1,
    nextRunAt: now,
    createdAt: now,
    updatedAt: now,
    collectionCursor: '0',
    tableCursor: '0',
    definition: taskDefinitionSchema.parse({
      name: 'Translate',
      enabled: true,
      onCollection: {
        contentKinds: ['document'],
        sourceIds: [],
        batchSize: 1,
        onlyNew: true,
      },
      nodes: [
        {
          id: 'translate',
          name: 'Translate',
          tools: [
            'task_article_translation_input',
            'task_article_translation_save',
          ],
          code: 'export default async()=>null',
        },
      ],
    }),
  };
  let backgroundEnabled = false;
  let modelReads = 0;
  const entry = installTranslation({
    db,
    settingsStore,
    applications,
    taskStore: { get: async (id) => (id === task.id ? task : undefined) },
    llmSettings: {
      get: async () => {
        modelReads++;
        return {
          enabled: true,
          backgroundEnabled,
          endpoint: 'https://fixture.invalid',
          model: 'example',
        };
      },
    },
  });
  await entry.articleTranslations.configure({ enabled: true, taskId: task.id });
  const before = await entry.collectionGate(task);
  assert.ok(before?.since);
  assert.equal(await entry.canSchedule(task), false);
  let projections = 0;
  entry.articleTranslations.attach = async (items) => {
    projections++;
    return items;
  };
  await entry.attachTranslations([]);
  assert.equal(projections, 1);
  await applications.change({
    id: 'translation',
    action: 'disable',
    revision: applications.list().revision,
  });
  assert.equal(await entry.collectionGate(task), undefined);
  assert.equal(await entry.canSchedule(task), true);
  assert.equal(modelReads, 1);
  await entry.attachTranslations([]);
  assert.equal(projections, 1);
  let removed = false;
  await assert.rejects(
    entry.guardDeletion(task.id, async () => {
      removed = true;
    }),
    { code: 'TASK_WORKFLOW_IN_USE' },
  );
  assert.equal(removed, false);
  await entry.guardDeletion(randomUUID(), async () => {
    removed = true;
  });
  assert.equal(removed, true);
  backgroundEnabled = true;
  await applications.change({
    id: 'translation',
    action: 'enable',
    revision: applications.list().revision,
  });
  assert.deepEqual(await entry.collectionGate(task), before);
  assert.equal(await entry.canSchedule(task), true);
  assert.equal(modelReads, 2);
  await entry.attachTranslations([]);
  assert.equal(projections, 2);
});
