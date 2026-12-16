import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { openApplications } from '../src/applications/catalog.ts';
import { installedPolicy } from '../src/applications/packages.ts';
import {
  createPolicies,
  policyId,
  policySamples,
  policyTrial,
} from '../src/policies/service.ts';
import { facts, validators } from '../src/policies/bindings.ts';

test('every installed application policy has a matching trial, input schema and output validator', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const apps = await openApplications(db);
  const rules = createPolicies(settingsStore, fixtureExecute, (id) =>
    installedPolicy(db, id),
  );
  const names = apps
    .list()
    .items.flatMap((item) => item.policies)
    .sort();
  assert.deepEqual(names, [...policyId.options].sort());
  assert.deepEqual(names, Object.keys(facts).sort());
  assert.deepEqual(names, Object.keys(validators).sort());
  for (const id of names) {
    const { code, hash } = await rules.get(id);
    const samples = policySamples(id);
    assert.ok(samples.length);
    for (const sample of samples) {
      const trial = policyTrial.parse({ id, code, sample });
      const result = await rules.preview(trial);
      assert.equal(result.hash, hash);
      assert.equal(result.id, id);
      assert.throws(() =>
        policyTrial.parse({
          id,
          code,
          sample: { ...sample, undeclared: true },
        }),
      );
    }
  }
});

test('background agent scopes exclude withdrawn tools and never expand on new installations', async (t) => {
  const { availableReads, repairAccess } =
    await import('../src/applications/bindings/agent-scope.ts');
  const { createPlatformTools } = await import('../src/ai/tools/index.ts');
  const { db } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db);
  const tools = createPlatformTools({
    applications,
  } as import('../src/ai/tools/index.ts').PlatformServices);
  const before = availableReads(tools, 'collect');
  assert.ok(before.includes('platform_adapters_get'));
  assert.ok(!availableReads(tools, 'find').includes('platform_adapters_get'));
  assert.ok(repairAccess(tools).includes('research_open_page'));
  await applications.change({ id: 'research', action: 'disable', revision: 1 });
  const narrowed = repairAccess(tools);
  assert.ok(!narrowed.includes('research_open_page'));
  assert.ok(narrowed.includes('sources_preview'));
  await applications.change({ id: 'research', action: 'enable', revision: 2 });
  assert.ok(!narrowed.includes('research_open_page'));
  assert.ok(repairAccess(tools).includes('research_open_page'));
  assert.deepEqual(repairAccess(undefined), []);
});
