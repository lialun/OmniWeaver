import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogChanges } from '../src/applications/changes.ts';
import { createPlatformBrowserService } from '../src/browser/service.ts';
import type { BrowserScopeOptions } from '@omniweaver/collector-sdk/host';

const url = 'https://example.invalid/';
const client = 'owner';
function setup() {
  const changes = catalogChanges();
  const state = { accounts: true, collection: true };
  const closed: string[] = [];
  let subscribers = 0,
    sourceReads = 0;
  const hooks = {
    lookup: async () => {},
    cookie: async () => {},
    command: async () => {},
  };
  const options = {
    applications: {
      enabled: (id: keyof typeof state) => state[id],
      onChange: (fn: () => void) => {
        subscribers++;
        const stop = changes.subscribe(fn);
        return () => {
          subscribers--;
          stop();
        };
      },
    },
    runtime: {
      createScope(scope: BrowserScopeOptions) {
        return {
          async command(action: string) {
            if (action === 'open') {
              await scope.cookies?.();
              return { sessionId: 'page' };
            }
            if (action === 'navigate' || action === 'goto')
              await hooks.command();
            return { url, title: 'Example' };
          },
          async close() {
            closed.push(scope.sourceId ?? 'anonymous');
          },
        };
      },
    },
    engine: {
      store: {
        getSource: async (id: string) => {
          sourceReads++;
          await hooks.lookup();
          return {
            id,
            url,
            ...(id === 'linked'
              ? { auth: { connectionId: 'account', driverKey: 'driver' } }
              : {}),
          };
        },
      },
    },
    secrets: {
      get: async () => {
        await hooks.cookie();
        return '[]';
      },
    },
    assets: {},
  } as unknown as Parameters<typeof createPlatformBrowserService>[0];
  return {
    browser: createPlatformBrowserService(options),
    closed,
    changes,
    state,
    hooks,
    subscribers: () => subscribers,
    sourceReads: () => sourceReads,
  };
}

test('deactivation revokes only affected browser sessions and reactivation never restores old sessions', async (t) => {
  const f = setup();
  const { browser, state, changes, closed } = f;
  t.after(() => browser.shutdown());
  const linked = await browser.open({ sourceId: 'linked' }, client);
  const local = await browser.open({ sourceId: 'local' }, client);
  const anonymous = await browser.open({ url }, client);
  const use = (s: typeof linked) =>
    browser.command(s.sessionId, client, 'navigate', { url });
  state.accounts = false;
  changes.notify();
  await assert.rejects(browser.open({ sourceId: 'linked' }, 'other'), {
    code: 'APPLICATION_DISABLED',
  });
  state.accounts = true;
  changes.notify();
  await assert.rejects(use(linked), { code: 'BROWSER_SESSION_UNAVAILABLE' });
  await use(local);
  await use(anonymous);
  assert.deepEqual(closed, ['linked']);
  state.collection = false;
  changes.notify();
  const reads = f.sourceReads();
  await assert.rejects(browser.open({ sourceId: 'local' }, 'other'), {
    code: 'APPLICATION_DISABLED',
  });
  assert.equal(f.sourceReads(), reads);
  state.collection = true;
  changes.notify();
  await assert.rejects(use(local), { code: 'BROWSER_SESSION_UNAVAILABLE' });
  await use(anonymous);
  assert.deepEqual(closed, ['linked', 'local']);
  await browser.open({ sourceId: 'linked' }, client);
  assert.equal(f.subscribers(), 1);
  await Promise.all([browser.shutdown(), browser.shutdown()]);
  assert.equal(f.subscribers(), 0);
  assert.equal(closed.length, 4);
});

for (const stage of ['lookup', 'cookie', 'command'] as const)
  test(
    'a rapid accounts disable and enable revokes a pending browser ' + stage,
    async (t) => {
      const { browser, hooks, changes, state, closed } = setup();
      t.after(() => browser.shutdown());
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      hooks[stage] = async () => {
        entered.resolve();
        await release.promise;
      };
      const pending = browser
        .open({ sourceId: 'linked' }, client)
        .then((session) =>
          stage === 'command'
            ? browser.command(session.sessionId, client, 'navigate', { url })
            : session,
        );
      await entered.promise;
      state.accounts = false;
      changes.notify();
      state.accounts = true;
      changes.notify();
      release.resolve();
      await assert.rejects(pending, { code: 'BROWSER_SESSION_UNAVAILABLE' });
      assert.deepEqual(closed, stage === 'lookup' ? [] : ['linked']);
    },
  );
