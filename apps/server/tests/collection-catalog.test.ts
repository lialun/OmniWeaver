import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { openApplications } from '../src/applications/catalog.ts';
import { installedPolicy, readBundled } from '../src/applications/packages.ts';
import { createApplicationUpdates } from '../src/applications/updates.ts';
import { createPolicies } from '../src/policies/service.ts';
import { catalogIndex, catalogInput } from '../src/policies/bindings.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';

const id = 'collection-catalog';
const change = `import type { Input,Decision } from '@omniweaver/policy';
export default function plan({states}:Input):Decision {
  return {failing:states.map(s=>s.enabled && s.persistentFailure && !s.repairing),
    order:'failures',searchFields:['description','scheduleGroup']};
}`;

test('source catalog decisions cover every state once and exclude all actual source data', () => {
  assert.equal(catalogInput.states.length, 80);
  catalogInput.states.forEach((state, index) =>
    assert.equal(catalogIndex(state), index),
  );
});

test('collection release defines catalog filtering, order and pre-pagination health across live edits and release upgrades', async (t) => {
  const { db, settingsStore } = await setup();
  t.after(() => db.close());
  const applications = await openApplications(db);
  const calls: unknown[] = [];
  const policies = createPolicies(
    settingsStore,
    async (options) => {
      calls.push(options.input);
      return fixtureExecute(options);
    },
    (key) => installedPolicy(db, key),
  );
  const rows = Array.from({ length: 1250 }, (_, i) => ({
    id: String(i),
    name: 'row ' + i,
    url: 'https://fixture.invalid/source/' + i,
    type: 'custom',
    description: 'fixture-only ' + i,
    scheduleGroup: 'team',
    enabled: i % 2 === 0,
    lastRun: { status: i % 2 === 0 ? 'failed' : 'interrupted' },
    persistentFailure: i % 4 === 0,
    running: false,
    repairing: i % 8 === 0,
    consecutiveFailures: i,
    itemCount: i,
    recentItemCount: i,
  }));
  const sources = {
    list: async () => rows,
    catalog: async () =>
      rows.map(({ itemCount, recentItemCount, ...row }) => row),
  };
  const tools = createPlatformTools({
    applications,
    policies,
    sources,
  } as unknown as PlatformServices);
  async function counts() {
    return (await tools.invoke('sources_summary', {})) as {
      total: number;
      failing: number;
      repairing: number;
    };
  }
  async function page(query: string) {
    return (await tools.invoke('sources_list', {
      query,
      limit: 2,
      offset: 1,
      catalogOnly: true,
    })) as { total: number; failing: number; items: Array<{ id: string }> };
  }
  assert.equal((await counts()).failing, 1250);
  assert.equal((await page('fixture-only')).total, 0);
  assert.equal((await page('FIXTURE.INVALID')).items[0].id, '1');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], catalogInput);
  const trial = { id, code: change, sample: catalogInput };
  const preview = (await tools.invoke('settings_policy_preview', {
    trial,
  })) as { hash: string };
  const saved = (await tools.invoke('settings_policy_change', {
    operation: {
      action: 'save',
      trial,
      expectedHash: preview.hash,
      expectedRevision: null,
    },
  })) as { revision: string };
  assert.equal((await counts()).failing, 156);
  const filtered = await page('TEAM');
  assert.equal(filtered.total, 1250);
  assert.equal(filtered.failing, 156);
  assert.deepEqual(
    filtered.items.map((row) => row.id),
    ['1248', '1247'],
  );
  assert.ok(!('itemCount' in filtered.items[0]));
  assert.equal((await page('fixture.invalid')).total, 0);
  assert.equal(rows[0].id, '0');
  await assert.rejects(
    policies.preview({
      ...trial,
      code: change.replace("'description'", "'credentials'"),
    }),
    /TYPE_ERROR/,
  );
  await assert.rejects(
    policies.preview({
      ...trial,
      code: change.replace("'description'", "'credentials' as 'url'"),
    }),
    { code: 'POLICY_INVALID' },
  );
  await assert.rejects(
    policies.preview({
      ...trial,
      code: change.replace('states.map', 'states.slice(1).map'),
    }),
    { code: 'POLICY_INVALID' },
  );
  assert.equal((await counts()).failing, 156);
  await policies.change({
    action: 'reset',
    id,
    expectedRevision: saved.revision,
  });
  assert.equal((await counts()).failing, 1250);
  const next = await readBundled('collection');
  next.manifest.version = '2.0.0';
  next.modules[id] = change;
  const updates = createApplicationUpdates(
    db,
    applications,
    settingsStore,
    policies,
    async () => next,
  );
  const plan = await updates.inspect('collection');
  await updates.upgrade({
    id: 'collection',
    revision: plan.revision,
    review: plan.review,
  });
  assert.equal((await counts()).failing, 156);
  assert.ok(
    calls.every((call) => !JSON.stringify(call).includes('fixture.invalid')),
  );
});

test('an installed collection release without the new slot retains its old lookup behavior', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const old = await readBundled('collection');
  old.manifest.policies = old.manifest.policies.filter((key) => key !== id);
  delete old.modules[id];
  const applications = await openApplications(
    db,
    'default',
    undefined,
    async (owner) => (owner === 'collection' ? old : readBundled(owner)),
  );
  const tools = createPlatformTools({
    applications,
    sources: {
      list: async () => [
        { type: 'custom', enabled: true, lastRun: { status: 'interrupted' } },
      ],
    },
  } as unknown as PlatformServices);
  assert.deepEqual(await tools.invoke('sources_summary', {}), {
    total: 1,
    enabled: 1,
    typeCounts: { custom: 1 },
    failing: 1,
    running: 0,
    repairing: 0,
  });
  await assert.rejects(tools.invoke('settings_policy_get', { id }), {
    code: 'APPLICATION_DISABLED',
  });
});
