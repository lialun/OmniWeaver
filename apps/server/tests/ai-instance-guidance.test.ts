import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuidanceService,
  loadGuidance,
  instanceFile,
} from '../src/ai/guidance.ts';
import {
  repairContext,
  chatContext,
  researchContext,
  readPrompt,
} from '../src/ai/context.ts';
import { setup } from './helpers.ts';

test('operator guidance revisions survive restarts, preserve required instructions and isolate scenes', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const store = app.settingsStore,
    service = createGuidanceService(store);
  const save = (
    id: string,
    content: string,
    expectedRevision: string | null = null,
  ) =>
    service.change({
      action: 'save',
      definition: { id, description: 'test', content },
      expectedRevision,
    });
  const initial = await save('repair', 'OLD_FIXTURE');
  assert.ok(initial.revision);
  const concurrent = await Promise.allSettled([
    save('repair', 'NEW_FIXTURE', initial.revision),
    save('repair', 'NEW_FIXTURE', initial.revision),
  ]);
  assert.equal(concurrent.filter((r) => r.status === 'fulfilled').length, 1);
  const read = await createGuidanceService(store).get('repair');
  assert.ok(read.entry);
  const snapshot = await loadGuidance(store);
  const restored = await service.change({
    action: 'rollback',
    id: 'repair',
    expectedRevision: read.entry.revision,
  });
  await save('research', 'RESEARCH_ONLY_FIXTURE');
  await save('research-plan', 'PLAN_ONLY_FIXTURE');
  const fresh = await loadGuidance(store);
  const repair = await repairContext(undefined, undefined, undefined, fresh);
  assert.match(repair.content, /OLD_FIXTURE/);
  assert.doesNotMatch(repair.content, /NEW_FIXTURE|RESEARCH_ONLY_FIXTURE/);
  assert.match(
    (await repairContext(undefined, undefined, undefined, snapshot)).content,
    /NEW_FIXTURE/,
  );
  const research = await researchContext(undefined, undefined, fresh);
  assert.match(research.content, /RESEARCH_ONLY_FIXTURE/);
  assert.match(
    await readPrompt('research-plan', undefined, fresh),
    /PLAN_ONLY_FIXTURE/,
  );
  assert.doesNotMatch(research.content, /OLD_FIXTURE|PLAN_ONLY_FIXTURE/);
  assert.doesNotMatch(
    (await chatContext(undefined, undefined, undefined, fresh)).content,
    /OLD_FIXTURE|RESEARCH_ONLY_FIXTURE/,
  );
  await assert.rejects(save('base', 'overwrite'));
  await assert.rejects(save('omniweaver-overview', 'overwrite'));
  await assert.rejects(
    readPrompt('repair', '/missing-fixture-directory', fresh),
    { code: 'AGENT_PROMPT_MISSING' },
  );
  await service.change({
    action: 'delete',
    expectedRevision: restored.revision,
    id: 'repair',
  });
  await assert.rejects(service.get('repair'), { code: 'GUIDANCE_NOT_FOUND' });
  await save('instance-check', 'METHOD_FIXTURE');
  assert.throws(() => instanceFile(fresh, 'instance-check', '../SKILL.md'));
});

test('operators can inspect, replace and roll back the complete business scene while the required base remains', async (t) => {
  const { createPlatformTools } = await import('../src/ai/tools/index.ts');
  const app = await setup();
  t.after(() => app.db.close());
  const tools = createPlatformTools({
    settings: app.settingsStore,
  } as import('../src/ai/tools/index.ts').PlatformServices);
  const inspect = async () =>
    (await tools.invoke('settings_prompt_read', { id: 'chat' })) as {
      revision: string | null;
      original: string;
      effective: string;
      mode: string;
    };
  const initial = await inspect();
  assert.equal(initial.mode, 'default');
  assert.equal(initial.revision, null);
  assert.equal(initial.original, initial.effective);
  const change = async (operation: unknown) =>
    (await tools.invoke('settings_guidance_change', { operation })) as {
      revision: string;
    };
  const first = await change({
    action: 'save',
    expectedRevision: null,
    definition: { id: 'chat', description: 'extra', content: 'ADD_FIXTURE' },
  });
  const extended = await inspect();
  assert.match(extended.effective, /ADD_FIXTURE/);
  assert.ok(extended.effective.startsWith(initial.original));
  const replacement = await change({
    action: 'save',
    expectedRevision: first.revision,
    definition: {
      id: 'chat',
      mode: 'replace',
      description: 'replacement',
      content: 'REPLACE_FIXTURE',
    },
  });
  const edited = await inspect();
  assert.equal(edited.effective, 'REPLACE_FIXTURE');
  assert.equal(edited.original, initial.original);
  const entries = await loadGuidance(app.settingsStore);
  const context = await chatContext(undefined, undefined, undefined, entries);
  assert.ok(context.content.includes(await readPrompt('base')));
  assert.match(context.content, /REPLACE_FIXTURE/);
  assert.doesNotMatch(context.content, /ADD_FIXTURE/);
  await assert.rejects(readPrompt('chat', '/missing-fixture', entries), {
    code: 'AGENT_PROMPT_MISSING',
  });
  const restore = await change({
    action: 'rollback',
    id: 'chat',
    expectedRevision: replacement.revision,
  });
  assert.equal((await inspect()).effective, extended.effective);
  await change({
    action: 'delete',
    id: 'chat',
    expectedRevision: restore.revision,
  });
  assert.deepEqual(await inspect(), initial);
  await assert.rejects(
    change({
      action: 'save',
      expectedRevision: null,
      definition: {
        id: 'instance-other',
        mode: 'replace',
        description: 'invalid',
        content: 'bad',
      },
    }),
    { code: 'INVALID_ARGUMENT' },
  );
});

test('official repair and discovery methods respect snapshot isolation and mandatory references', async (t) => {
  const app = await setup();
  t.after(() => app.db.close());
  const service = createGuidanceService(app.settingsStore);
  const old = await loadGuidance(app.settingsStore);
  for (const [id, content] of [
    ['method-repair-diagnosis', 'OWNER_DIAGNOSIS'],
    ['method-research-pass', 'OWNER_RESEARCH'],
  ])
    await service.change({
      action: 'save',
      definition: { id, description: 'test', content, mode: 'replace' },
      expectedRevision: null,
    });
  const current = await loadGuidance(app.settingsStore);
  assert.doesNotMatch(
    (await repairContext(undefined, undefined, undefined, old)).content,
    /OWNER_DIAGNOSIS/,
  );
  const repair = await repairContext(undefined, undefined, undefined, current);
  assert.match(repair.content, /OWNER_DIAGNOSIS/);
  assert.doesNotMatch(repair.content, /OWNER_RESEARCH/);
  const research = await researchContext(undefined, undefined, current);
  assert.match(research.content, /OWNER_RESEARCH/);
  assert.doesNotMatch(research.content, /OWNER_DIAGNOSIS/);
  await assert.rejects(
    researchContext('/missing-fixture', undefined, current),
    { code: 'SKILL_FILE_UNAVAILABLE' },
  );
});
