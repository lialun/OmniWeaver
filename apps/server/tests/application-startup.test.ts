import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applicationLifecycle } from '../src/applications/lifecycle.ts';
import type { ApplicationId } from '../src/applications/catalog.ts';

test('startup follows installed dependencies before activation and ignores disabled packages', async () => {
  const lifecycle = applicationLifecycle();
  const events: string[] = [];
  const items = [
    { id: 'research', requires: ['collection'], state: 'enabled' },
    { id: 'translation', requires: ['collection'], state: 'disabled' },
    { id: 'collection', requires: [], state: 'enabled' },
  ] satisfies { id: ApplicationId; requires: ApplicationId[]; state: string }[];
  const catalog = { list: () => ({ items }), automationFor: () => undefined };
  for (const { id } of items) {
    lifecycle.recovery.set(id, async () => {
      events.push('recover ' + id);
    });
    lifecycle.background.set(id, () => {
      events.push('activate ' + id);
      return () => {
        events.push('stop ' + id);
      };
    });
  }
  await lifecycle.prepareAll(catalog);
  await lifecycle.activateAll(catalog);
  await lifecycle.activateAll(catalog);
  assert.deepEqual(events, [
    'recover collection',
    'recover research',
    'activate collection',
    'activate research',
  ]);
  await lifecycle.close();
  assert.equal(events.length, 6);
});

test('a missing dependency or cycle cannot partially launch unrelated work', async () => {
  const lifecycle = applicationLifecycle();
  let starts = 0;
  lifecycle.background.set('accounts', () => {
    starts++;
    return () => {};
  });
  for (const state of ['enabled', 'absent']) {
    const catalog = {
      list: () => ({
        items: [
          { id: 'accounts', state: 'enabled', requires: [] },
          { id: 'collection', state: 'enabled', requires: ['research'] },
          { id: 'research', state, requires: ['collection'] },
        ] satisfies {
          id: ApplicationId;
          requires: ApplicationId[];
          state: string;
        }[],
      }),
      automationFor: () => undefined,
    };
    await assert.rejects(
      lifecycle.activateAll(catalog),
      /APPLICATION_DEPENDENCY/,
    );
  }
  assert.equal(starts, 0);
  await lifecycle.close();
});

test('a release can withdraw automation and only an explicit resume starts its replacement', async (t) => {
  const { setup } = await import('./helpers.ts');
  const { openApplications } = await import('../src/applications/catalog.ts');
  const { readBundled } = await import('../src/applications/packages.ts');
  const { db } = await setup();
  t.after(() => db.close());
  const lifecycle = applicationLifecycle();
  t.after(() => lifecycle.close());
  const events: string[] = [];
  lifecycle.register('observeFailure', () => {
    events.push('observe');
    return () => {
      events.push('withdraw');
    };
  });
  const apps = await openApplications(db, 'default', lifecycle);
  await lifecycle.activateAll(apps);
  const id = 'repair';
  const prior = await readBundled(id);
  const release = (
    version: string,
    automation: typeof prior.manifest.automation,
  ) => ({
    ...prior,
    manifest: { ...prior.manifest, version, automation },
  });
  const commits: number[] = [];
  const detach = apps.onChange(() => commits.push(apps.list().revision));
  const remove = release('2.0.0', null);
  await assert.rejects(
    apps.publish(remove, 1, async () => {
      throw Error('cancel');
    }),
    /cancel/,
  );
  assert.deepEqual(events, ['observe']);
  assert.deepEqual(commits, []);
  await apps.publish(remove, 1, async () => {});
  assert.equal(apps.enabled(id), true);
  assert.equal(apps.automationFor(id), undefined);
  assert.deepEqual(events, ['observe', 'withdraw']);
  const replacement = release('3.0.0', prior.manifest.automation);
  await apps.publish(replacement, 2, async () => {});
  assert.deepEqual(commits, [2, 3]);
  detach();
  assert.equal(
    apps.list().items.find((item) => item.id === id)?.automation?.paused,
    true,
  );
  assert.equal((await openApplications(db)).automationFor(id), undefined);
  await assert.rejects(
    apps.change({ id, action: 'resume_automation', revision: 2 }),
    { code: 'APPLICATION_CONFLICT' },
  );
  assert.deepEqual(events, ['observe', 'withdraw']);
  await apps.change({ id, action: 'resume_automation', revision: 3 });
  assert.deepEqual(events, ['observe', 'withdraw', 'observe']);
  assert.deepEqual(commits, [2, 3]);
});

test('dormant application hosts are never constructed and reactivation waits for the prior instance', async () => {
  const lifecycle = applicationLifecycle();
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  let generation = 0;
  const report = lifecycle.service('report', () => {
    const id = ++generation;
    events.push('create ' + id);
    return {
      id,
      async close() {
        events.push('closing ' + id);
        await gate.promise;
        events.push('closed ' + id);
      },
    };
  });
  lifecycle.service('research', () => {
    throw Error('inactive host created');
  });
  lifecycle.recovery.set('report', async () => {
    events.push('recover ' + report.get().id);
  });
  assert.equal(report.peek(), undefined);
  await lifecycle.prepare('report');
  await lifecycle.apply('report', true);
  const old = report.get();
  await lifecycle.apply('report', true);
  assert.equal(report.get(), old);
  const stop = lifecycle.apply('report', false);
  const recover = lifecycle.prepare('report');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['create 1', 'recover 1', 'closing 1']);
  gate.resolve();
  await Promise.all([stop, recover]);
  assert.equal(report.get().id, 2);
  await lifecycle.close();
  assert.deepEqual(events, [
    'create 1',
    'recover 1',
    'closing 1',
    'closed 1',
    'create 2',
    'recover 2',
    'closing 2',
    'closed 2',
  ]);
  assert.throws(() => report.get(), /SERVICE_STOPPED/);
});

test('suspending a retained host preserves its identity until shutdown without opening dormant connections', async () => {
  const lifecycle = applicationLifecycle();
  const events: string[] = [];
  const accounts = lifecycle.service(
    'accounts',
    () => {
      events.push('created');
      return {
        async close() {
          events.push('closed');
        },
      };
    },
    async () => {
      events.push('suspended');
    },
  );
  await lifecycle.apply('accounts', false);
  assert.deepEqual(events, []);
  const identity = accounts.get();
  await lifecycle.apply('accounts', false);
  await lifecycle.apply('accounts', true);
  assert.equal(accounts.get(), identity);
  await lifecycle.close();
  assert.deepEqual(events, ['created', 'suspended', 'closed']);
});

test('an anonymous collector cannot cause initialization of an external account host', async () => {
  const { sourceCredentials } = await import('../src/source/credentials.ts');
  const { sourceInputSchema } = await import('@omniweaver/collector-engine');
  const source = sourceInputSchema.parse({
    name: 'Public',
    url: 'https://example.invalid',
    type: 'custom',
    code: 'export default ()=>[];',
  });
  const lookup = await sourceCredentials(source, {
    accountsEnabled: () => false,
    authStore: {
      async getConnection() {
        throw Error('unexpected external lookup');
      },
    },
    get authService(): never {
      throw Error('unexpected account host creation');
    },
    secretStore: {
      async get() {
        return undefined;
      },
    },
  });
  assert.equal(await lookup('optional', source.url), undefined);
});

test('empty startup and ordinary restarts read only manifests, installation loads one selected body', async (t) => {
  const { setup } = await import('./helpers.ts');
  const { openApplications } = await import('../src/applications/catalog.ts');
  const { readManifest, readBundled } =
    await import('../src/applications/packages.ts');
  const { db } = await setup();
  t.after(() => db.close());
  const loads: ApplicationId[] = [];
  const load = async (id: ApplicationId) => {
    loads.push(id);
    return readBundled(id);
  };
  const first = await openApplications(
    db,
    'empty',
    undefined,
    load,
    readManifest,
  );
  assert.deepEqual(loads, []);
  await first.change({
    id: 'topics',
    action: 'install',
    revision: first.list().revision,
  });
  assert.deepEqual(loads, ['topics']);
  const restarted = await openApplications(
    db,
    'default',
    undefined,
    load,
    readManifest,
  );
  assert.deepEqual(loads, ['topics']);
  assert.deepEqual(restarted.list(), first.list());
});
