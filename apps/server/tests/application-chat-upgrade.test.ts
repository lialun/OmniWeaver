import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createPolicies } from '../src/policies/service.ts';
import { createApplicationUpdates } from '../src/applications/updates.ts';
import { readBundled, installedPolicy } from '../src/applications/packages.ts';
import {
  openApplications,
  guidanceAvailable,
} from '../src/applications/catalog.ts';
import { createGuidanceService, loadGuidance } from '../src/ai/guidance.ts';
import { setup } from './helpers.ts';
const id = 'collection',
  scene = 'chat-collection',
  key = scene + '.md';
async function fixture(t: TestContext) {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  const original = await readBundled(id);
  const candidate = structuredClone(original);
  candidate.manifest.version = '8.0.0';
  const updates = createApplicationUpdates(
    db,
    apps,
    settingsStore,
    createPolicies(settingsStore, fixtureExecute, (name) =>
      installedPolicy(db, name),
    ),
    async () => structuredClone(candidate),
  );
  const approve = (
    plan: Awaited<ReturnType<typeof updates.inspect>>,
    merged = {},
  ) =>
    updates.upgrade({
      id,
      revision: plan.revision,
      review: plan.review,
      merged,
    });
  return { db, settingsStore, apps, original, candidate, updates, approve };
}

test('an optional operator prompt can be retired, stays absent after restart and can return with new defaults', async (t) => {
  const { db, settingsStore, apps, original, candidate, updates, approve } =
    await fixture(t);
  candidate.manifest.prompts = candidate.manifest.prompts.filter(
    (name) => name !== scene,
  );
  delete candidate.modules[key];
  const stale = await updates.inspect(id);
  const retired = stale.prompts.find((prompt) => prompt.key === key)!;
  assert.equal(retired.incoming, null);
  assert.equal(retired.removed, true);
  assert.equal(retired.original, original.modules[key]);
  assert.equal(retired.current, retired.original);
  const guidance = createGuidanceService(settingsStore, (name) =>
    guidanceAvailable(apps, name),
  );
  const save = async (content: string, expectedRevision: string | null) =>
    guidance.change({
      action: 'save',
      definition: {
        id: scene,
        description: 'Local instructions',
        mode: 'replace',
        content,
      },
      expectedRevision,
    });
  await save('Local changes', null);
  await assert.rejects(approve(stale), { code: 'APPLICATION_CONFLICT' });
  const customized = await updates.inspect(id);
  assert.equal(
    customized.prompts.find((p) => p.name === scene)?.current,
    'Local changes',
  );
  for (const merged of [{}, { [key]: 'Ignore the removal' }])
    await assert.rejects(approve(customized, merged), {
      code: 'APPLICATION_MERGE_REQUIRED',
    });
  const kept = (await loadGuidance(settingsStore)).find(
    (entry) => entry.id === scene,
  )!;
  assert.equal(kept.content, 'Local changes');
  assert.equal(guidanceAvailable(apps, scene), true);
  await save(original.modules[key], kept.revision);
  await approve(await updates.inspect(id));
  assert.equal(guidanceAvailable(apps, scene), false);
  assert.equal(guidanceAvailable(await openApplications(db), scene), false);
  assert.ok(
    !(await apps.operatorPrompts()).some((entry) => entry.name === scene),
  );
  assert.ok(
    !(await loadGuidance(settingsStore)).some((entry) => entry.id === scene),
  );
  await assert.rejects(save('Too late', null), {
    code: 'APPLICATION_DISABLED',
  });
  candidate.manifest.version = '8.1.0';
  candidate.manifest.prompts.push(scene);
  candidate.modules[key] = 'New official defaults';
  const added = await updates.inspect(id);
  assert.equal(
    added.added.find((item) => item.name === scene)?.incoming,
    candidate.modules[key],
  );
  await approve(added);
  assert.equal(
    (await apps.operatorPrompts()).find((item) => item.name === scene)?.body,
    candidate.modules[key],
  );
});

test('withdrawal cannot remove required prompts or methods, or excuse a missing declared file', async (t) => {
  const { candidate, updates, apps } = await fixture(t);
  for (const name of [
    'research-collector-review',
    'method-add-source',
  ] as const) {
    const copy = structuredClone(candidate);
    copy.manifest.prompts = copy.manifest.prompts.filter((n) => n !== name);
    copy.manifest.methods = copy.manifest.methods.filter((n) => n !== name);
    delete copy.modules[name + '.md'];
    await assert.rejects(
      apps.publish(copy, apps.list().revision, async () => {}),
      { code: 'APPLICATION_INCOMPATIBLE' },
    );
  }
  delete candidate.modules[key];
  await assert.rejects(updates.inspect(id), {
    code: 'APPLICATION_MODULE_MISSING',
  });
});

test('a release preserves untouched local policy and appended guidance without copying them through the model', async (t) => {
  const { db, settingsStore, candidate, updates, approve } = await fixture(t);
  const policies = createPolicies(settingsStore, fixtureExecute, (name) =>
    installedPolicy(db, name),
  );
  const policy = 'collection-retry';
  const original = await policies.get(policy);
  const trial = {
    id: policy,
    code: original.code + '\n// Local retry settings',
    sample: original.sample,
  };
  const preview = await policies.preview(trial);
  await policies.change({
    action: 'save',
    trial,
    expectedHash: preview.hash,
    expectedRevision: null,
  });
  const guidance = createGuidanceService(settingsStore);
  await guidance.change({
    action: 'save',
    expectedRevision: null,
    definition: {
      id: scene,
      mode: 'append',
      content: 'Keep this note',
      description: 'Local',
    },
  });
  const before = await loadGuidance(settingsStore);
  const local = await policies.get(policy);
  candidate.modules['research-collector-review.md'] += '\nCheck every source.';
  const plan = await updates.inspect(id);
  await assert.rejects(approve(plan, { 'unknown.md': 'unreviewed' }), {
    code: 'APPLICATION_MERGE_REQUIRED',
  });
  await approve(plan);
  assert.deepEqual(await loadGuidance(settingsStore), before);
  assert.deepEqual(await policies.get(policy), local);
  assert.equal((await updates.inspect(id)).available, false);
});
